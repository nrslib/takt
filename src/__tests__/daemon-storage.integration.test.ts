import { once } from 'node:events';
import * as spawnModule from '../shared/utils/spawn.js';
import { AsyncCommand } from '../infra/daemon/command.js';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { ensurePrivateDirectory, readEntirePrivateFile, readPrivateFile, writePrivateFile } from '../infra/daemon/privateFile.js';
import * as privateFiles from '../infra/daemon/privateFile.js';
import * as sensitiveText from '../shared/utils/sensitiveText.js';
import { RETAINED_TOOL_OUTPUT_BYTES } from '../shared/tool-activity/outputLimit.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { createDirectorSlackConversationPort } from '../features/director/slackConversationPort.js';
import { publishGoalRevisions } from '../features/director/goalRevision.js';
import { publishPendingGoalAnswers } from '../features/daemon/pendingInquiryAnswers.js';
import { createSlackInquiryDelivery } from '../features/manager/slackInquiryDelivery.js';
import { ManagerImageAttachments } from '../features/manager/imageAttachments.js';
import { createSessionImageAttachmentStore } from '../features/interactive/imageAttachments.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import type { ConversationInput, OutputVersion, PortOutput, SnapshotItem } from '../features/manager/conversationPort.js';
import { orderSnapshotItems, snapshotItemKey } from '../features/manager/snapshotChanges.js';
import type { ConversationToolEvent } from '../shared/types/conversation-activity.js';
import { finishDaemonStartup, readDaemonOwner, readDaemonStartupDeadline, recordDaemonStartupProgress, registerDaemonOwner, removeDaemonOwner, writeDaemonOwner } from '../infra/daemon/owner.js';
import { conversationIpcEndpoint, readDaemonIpcState, resolveDaemonConfigDirectory, writeDaemonIpcState } from '../infra/daemon/ipcEndpoint.js';
import { DaemonLogger } from '../infra/daemon/logger.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import { DaemonPersistedFiles } from '../infra/daemon/persistedFiles.js';
import { DaemonNotifications, managerResultNotificationId } from '../infra/daemon/notifications.js';
import { ProposalDeliveries } from '../infra/daemon/proposalDeliveries.js';
import { readManagerGithubAccounts, saveManagerGithubAccount } from '../infra/config/global/managerGithubAccounts.js';
import { ConversationImageStore } from '../infra/conversations/imageAttachments.js';
import { goalAgreement } from '../infra/goals/revision.js';
import { GoalSchema } from '../infra/goals/schema.js';
import { answerInquiry, createInquiry } from '../infra/goals/inquiry.js';
import { SlackInquiryBindings } from '../infra/slack/inquiryBindings.js';
import type { SlackClient } from '../infra/slack/client.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationRecordSchema } from '../infra/conversations/schema.js';
import { webOperationEventId, webOperationRequestId } from '../core/daemon/webOperation.js';
import type { AcceptedEvent, Admission } from '../core/daemon/events.js';
import { type TurnIdentity, type TurnResult } from '../core/daemon/messages.js';
import type { IoOptions } from '../core/daemon/io.js';
import { deferred } from './helpers/controlledDaemon.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import { scenarioText, secretFragmentsIn, splitSecretScenarios } from './helpers/split-secret-scenarios.js';

const injection = vi.hoisted(() => ({
  beforeSync: undefined as ((path: string) => Promise<void>) | undefined,
  afterRename: undefined as ((path: string, temporary: string) => void) | undefined,
  afterDirectorySync: undefined as ((path: string) => void) | undefined,
  beforeTemporaryUnlink: undefined as ((path: string) => void) | undefined,
  afterTemporaryUnlink: undefined as ((path: string) => void) | undefined,
  renameFailure: false,
  afterRenameFailure: false,
  eventDirectorySyncFailure: false,
  directorySyncFailure: undefined as string | undefined,
  eventUnlinkFailure: undefined as string | undefined,
  temporaryUnlinkFailure: false,
  lockReleaseFailures: 0,
  unlinkBeforeOpen: undefined as string | undefined,
  toolReadBytes: 0,
  failToolRead: false,
}));
vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return { ...fs,
    unlink: async (...args: Parameters<typeof fs.unlink>) => {
      if (String(args[0]).endsWith('.tmp')) injection.beforeTemporaryUnlink?.(String(args[0]));
      if (injection.temporaryUnlinkFailure && String(args[0]).endsWith('.tmp')) {
        injection.temporaryUnlinkFailure = false;
        throw Object.assign(new Error('temporary cleanup failed'), { code: 'EIO' });
      }
      if (injection.eventUnlinkFailure === args[0]) {
        injection.eventUnlinkFailure = undefined;
        throw Object.assign(new Error('event rollback failed'), { code: 'EIO' });
      }
      if (injection.lockReleaseFailures > 0 && basename(String(args[0])) === '.lock') {
        injection.lockReleaseFailures--;
        throw Object.assign(new Error('lock release failed'), { code: 'EIO' });
      }
      await fs.unlink(...args);
      if (String(args[0]).endsWith('.tmp')) injection.afterTemporaryUnlink?.(String(args[0]));
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      if (injection.unlinkBeforeOpen !== undefined && String(args[0]).endsWith(injection.unlinkBeforeOpen)) {
        injection.unlinkBeforeOpen = undefined;
        await fs.unlink(String(args[0])).catch(() => undefined);
      }
      const file = await fs.open(...args);
      const temporary = String(args[0]).endsWith('.tmp');
      const eventDirectory = args[1] === 'r' && basename(String(args[0])) === 'daemon-events';
      const observeDirectorySync = args[1] === 'r' && injection.afterDirectorySync !== undefined;
      const toolHistory = String(args[0]).endsWith('.jsonl');
      if (!temporary && !eventDirectory && !observeDirectorySync && !toolHistory) return file;
      return new Proxy(file, { get(target, property) {
        const value: unknown = Reflect.get(target, property);
        if (toolHistory && (property === 'read' || property === 'readFile') && typeof value === 'function') {
          return async (...input: unknown[]) => {
            if (injection.failToolRead) {
              injection.failToolRead = false;
              throw Object.assign(new Error('history read failed'), { code: 'EIO' });
            }
            const result: unknown = await Reflect.apply(value, target, input);
            injection.toolReadBytes += Buffer.isBuffer(result) ? result.length : typeof result === 'string' ? Buffer.byteLength(result)
              : (result as { bytesRead: number }).bytesRead;
            return result;
          };
        }
        if (property === 'sync') return async () => {
          if (observeDirectorySync && args[0] === injection.directorySyncFailure) {
            injection.directorySyncFailure = undefined;
            throw Object.assign(new Error('directory sync failed'), { code: 'EIO' });
          }
          if (eventDirectory && injection.eventDirectorySyncFailure) {
            injection.eventDirectorySyncFailure = false;
            throw Object.assign(new Error('event directory sync failed'), { code: 'EIO' });
          }
          await target.sync();
          if (temporary) await injection.beforeSync?.(String(args[0]));
          if (observeDirectorySync) injection.afterDirectorySync?.(String(args[0]));
        };
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    },
    rename: async (...args: Parameters<typeof fs.rename>) => {
      if (injection.renameFailure) { injection.renameFailure = false; throw Object.assign(new Error('rename failed'), { code: 'EIO' }); }
      await fs.rename(...args);
      injection.afterRename?.(String(args[1]), String(args[0]));
      if (injection.afterRenameFailure) { injection.afterRenameFailure = false; throw Object.assign(new Error('commit acknowledgement failed'), { code: 'EIO' }); }
    },
  };
});
vi.mock('../infra/daemon/process.js', () => ({
  readProcessOwner: async (pid: number) => ({ pid, startTime: 'darwin-start-v2:1234' }),
  observeProcess: async (owner: { pid: number }) => owner.pid === process.pid ? { kind: 'alive', owner } : { kind: 'dead' },
}));

const roots: string[] = [];
const signal = (): AbortSignal => new AbortController().signal;
const io = (): IoOptions => ({ signal: signal(), timeoutMs: 5000 });
async function root(): Promise<string> { const path = await mkdtemp(join(tmpdir(), 'takt-daemon-storage-')); roots.push(path); return path; }
it('rejects a director recipient in standalone inquiry storage without changing the saved file', async () => {
  const directory = await root();
  const workspaceId = randomUUID();
  const question = { ...createInquiry({ body: 'Standalone question' }), recipient: 'director' };
  const path = join(directory, 'workspaces', workspaceId, 'inquiries', `${question.id}.json`);
  const serialized = JSON.stringify(question);
  await writePrivateFile(path, serialized);
  await expect(new DaemonPersistedFiles(directory).readWorkspaceInquiry(workspaceId, question.id)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(serialized);
});
function event(id: string, sequence: number, text = id): AcceptedEvent {
  return { eventId: id, requestId: id, conversationId: 'conversation', source: 'tui', occurredAt: '2026-11-03T00:00:00Z',
    event: { kind: 'human_command', command: { kind: 'message', text }, speaker: { namespace: 'test', id: 'human' }, agentOverrides: { provider: 'codex', model: 'test' } },
    operationId: `operation-${id}`, acceptedSequence: sequence, lane: 'human' };
}
function result(input: AcceptedEvent): TurnResult {
  return { conversationId: input.conversationId, operationId: input.operationId, generation: 1, event: input, outcome: { kind: 'interrupted' } };
}
function directorRequest(name: string, sequence: number): AcceptedEvent {
  return { ...event(name, sequence), conversationId: conversationId({ kind: 'repository', repositoryDirectory: `/repository-${name}` }),
    source: 'director', lane: 'other', event: { kind: 'director_message', directorConversationId: conversationId({ kind: 'daemon' }), text: name } };
}
async function settle(store: FileEventStore, input: AcceptedEvent, outcome: TurnResult['outcome']): Promise<void> {
  const output = { ...result(input), outcome };
  await store.markStarted(input.eventId, output);
  await store.saveResult(input.eventId, output);
  await store.markSettled(input.eventId, output);
}
const assignment = { kind: 'repository' as const, repositoryDirectory: '/repo' };
const id = conversationId(assignment);
const turn = { conversationId: id, operationId: 'turn-1', generation: 1 };
function record() {
  return ConversationRecordSchema.parse({ schemaVersion: 2, id, agent: 'manager', assignment,
    counterpart: { namespace: 'test', id: 'human' }, lastSpeaker: null, provider: 'codex', model: null, sessionId: null,
    bindings: [], revision: 0, proposals: [], approvals: [], running: null });
}

function failTemporaryCleanupOf(target: string, { publication = 1, failSync = false } = {}) {
  let temporary: string | undefined;
  let synchronized = process.platform === 'win32';
  const publish = vi.fn();
  const fail = vi.fn((_synchronized: boolean) => {
    throw Object.assign(new Error('temporary cleanup failed'), { code: 'EIO' });
  });
  injection.afterRename = (path, source) => {
    if (path !== target) return;
    publish();
    if (publish.mock.calls.length === publication) {
      temporary = source;
      if (failSync) injection.directorySyncFailure = dirname(target);
    }
  };
  injection.afterDirectorySync = (path) => {
    if (temporary !== undefined && path === dirname(target)) synchronized = true;
  };
  injection.beforeTemporaryUnlink = (path) => {
    if (path === temporary && fail.mock.calls.length === 0) fail(synchronized);
  };
  return { publish, fail };
}

function createProposalPort(directory: string) {
  const input: ConversationInput = { open: vi.fn(), submit: vi.fn(), snapshot: vi.fn(), detach: vi.fn(), prepareImage: vi.fn() };
  const client: SlackClient = { start: vi.fn(), stopAccepting: vi.fn(), close: vi.fn(),
    postMessage: vi.fn(), postThreadMessage: vi.fn(), updateMessage: vi.fn() };
  const post = vi.mocked(client.postMessage).mockResolvedValue({ kind: 'delivered', parentTs: 'posted' });
  const port = createDirectorSlackConversationPort({ configDirectory: directory, channelId: 'C0DIR', input, client, language: 'en' });
  return { port, post };
}

function proposalPath(directory: string, key: string, folder = 'proposal-deliveries'): string {
  return join(directory, folder, `${createHash('sha256').update(key).digest('hex')}.json`);
}

it('posts a Director proposal after a one-time EIO cleaning up its synchronized sending record', async () => {
  const directory = await root();
  const notice = { id: 'proposal-event', message: 'Review this proposal', proposalEvent: { proposals: [] } };
  const key = JSON.stringify([notice.id, 0]);
  const path = proposalPath(directory, key);
  const { fail, publish } = failTemporaryCleanupOf(path);
  const { port, post } = createProposalPort(directory);
  const log = vi.fn();
  const restoreLog = installDaemonErrorLog(log);
  try {
    const delivered = await port.notifications.deliver([notice]).then(() => 'delivered', (error: unknown) => error);
    expect(fail.mock.calls).toEqual([[true]]);
    expect({ delivered, posts: post.mock.calls, record: JSON.parse(await readFile(path, 'utf8')) }).toEqual({
      delivered: 'delivered', posts: [['C0DIR', notice.message, []]],
      record: expect.objectContaining({ key, state: 'completed', timestamp: 'posted' }),
    });
    await port.notifications.deliver([{ ...notice, message: 'Different on replay' }]);
    expect(post).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledTimes(2);
    expect(log.mock.calls.flat()).toEqual(['temporary cleanup failed']);
  } finally {
    await port.close();
    restoreLog();
  }
});

it('starts proposal delivery after synchronized batch cleanup fails', async () => {
  const directory = await root();
  const notice = { id: 'proposal-event', message: 'Saved proposal', proposalEvent: { proposals: [] } };
  const { fail, publish } = failTemporaryCleanupOf(proposalPath(directory, notice.id, 'proposal-delivery-batches'));
  const { port, post } = createProposalPort(directory);
  try {
    await port.notifications.deliver([notice]);
    await port.notifications.deliver([{ ...notice, message: 'Changed text' }]);
    expect(fail.mock.calls).toEqual([[true]]);
    expect(publish).toHaveBeenCalledOnce();
    expect(post.mock.calls).toEqual([['C0DIR', notice.message, []]]);
  } finally { await port.close(); }
});

it('delivers the next fragment despite synchronized proposal completion cleanup failure', async () => {
  const directory = await root();
  const eventId = 'proposal-event';
  const firstPath = proposalPath(directory, JSON.stringify([eventId, 0]));
  const messages = ['First fragment', 'Second fragment'];
  const groups = [messages.map((text) => JSON.stringify({ text, blocks: [] }))];
  const store = new ProposalDeliveries(directory);
  await store.prepareEvent(eventId, 'C_SAVED', groups);
  const fault = failTemporaryCleanupOf(firstPath, { publication: 2 });
  const { port, post } = createProposalPort(directory);
  try {
    const notice = { id: eventId, message: 'Changed text', proposalEvent: { proposals: [] } };
    await port.notifications.deliver([notice]);
    await port.notifications.deliver([notice]);
    expect(fault.fail.mock.calls).toEqual([[true]]);
    expect(fault.publish).toHaveBeenCalledTimes(2);
    expect(post.mock.calls).toEqual(messages.map((text) => ['C_SAVED', text, []]));
    for (const index of messages.keys()) {
      expect(JSON.parse(await readFile(proposalPath(directory, JSON.stringify([eventId, index])), 'utf8')))
        .toMatchObject({ state: 'completed', timestamp: 'posted' });
    }
  } finally { await port.close(); }
});

it.each(['current', 'legacy'] as const)('resumes a rejected %s proposal after synchronized sending cleanup fails', async (format) => {
  const directory = await root();
  const eventId = 'proposal-event';
  const notice = { id: eventId, message: 'Changed text', proposalEvent: { proposals: [] } };
  const key = JSON.stringify(format === 'current' ? [eventId, 0] : [eventId, 'C_SAVED', 0]);
  const content = JSON.stringify({ text: 'Saved text', blocks: [] });
  const store = new ProposalDeliveries(directory);
  await store.begin(key, content, 'C_SAVED');
  await store.reject(key, { retryAt: Date.now() - 1 });
  const path = proposalPath(directory, key);
  const { fail, publish } = failTemporaryCleanupOf(path);
  const { port, post } = createProposalPort(directory);
  try {
    await port.notifications.deliver([notice]);
    await port.notifications.deliver([notice]);
    expect(fail.mock.calls).toEqual([[true]]);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(post.mock.calls).toEqual([['C_SAVED', 'Saved text', []]]);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ state: 'completed', timestamp: 'posted' });
  } finally { await port.close(); }
});

it('schedules retry after synchronized proposal rejection cleanup fails', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const directory = await root();
  const notice = { id: 'proposal-event', message: 'Review this proposal', proposalEvent: { proposals: [] } };
  const path = proposalPath(directory, JSON.stringify([notice.id, 0]));
  const { fail } = failTemporaryCleanupOf(path, { publication: 2 });
  const { port, post } = createProposalPort(directory);
  const retryAt = Date.now() + 1000;
  post.mockResolvedValueOnce({ kind: 'unavailable', reason: 'rate limited', rejection: { retryAt } });
  const retried = deferred<void>();
  post.mockImplementationOnce(async () => { retried.resolve(); return { kind: 'delivered', parentTs: 'retried' }; });
  try {
    await port.notifications.deliver([notice]);
    expect(fail.mock.calls).toEqual([[true]]);
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ state: 'rejected', retryAt });
    await vi.advanceTimersByTimeAsync(999);
    expect(post).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await retried.promise;
    await port.close();
    expect(post.mock.calls).toEqual(Array.from({ length: 2 }, () => ['C0DIR', notice.message, []]));
    expect(JSON.parse(await readFile(path, 'utf8'))).toMatchObject({ state: 'completed', timestamp: 'retried' });
  } finally { await port.close(); }
});

it.skipIf(process.platform === 'win32')('does not post a proposal when sending sync and cleanup both fail', async () => {
  const directory = await root();
  const notice = { id: 'proposal-event', message: 'Review this proposal', proposalEvent: { proposals: [] } };
  const { fail, publish } = failTemporaryCleanupOf(proposalPath(directory, JSON.stringify([notice.id, 0])), { failSync: true });
  const { port, post } = createProposalPort(directory);
  try {
    await expect(port.notifications.deliver([notice])).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: 'directory sync failed' }), expect.objectContaining({ message: 'temporary cleanup failed' })],
    });
    expect(fail.mock.calls).toEqual([[false]]);
    expect(publish).toHaveBeenCalledOnce();
    expect(post).not.toHaveBeenCalled();
  } finally { await port.close(); }
});

it('updates the existing Slack inquiry after synchronized binding cleanup fails', async () => {
  const directory = await root();
  const repositoryDirectory = '/repo';
  const bindings = new SlackInquiryBindings(directory, repositoryDirectory);
  const path = proposalPath(directory, repositoryDirectory, 'slack-inquiries');
  const { fail, publish } = failTemporaryCleanupOf(path);
  const postMessage = vi.fn<SlackClient['postMessage']>().mockResolvedValue({ kind: 'delivered', parentTs: 'posted' });
  const updateMessage = vi.fn<SlackClient['updateMessage']>().mockResolvedValue({ kind: 'delivered' });
  const client: SlackClient = { start: vi.fn(), stopAccepting: vi.fn(), close: vi.fn(), postMessage, updateMessage, postThreadMessage: vi.fn() };
  const delivery = createSlackInquiryDelivery({ client, bindings, channelId: 'C0DIR', language: 'en', source: 'Director' });
  const target = { goalId, repositoryDirectory };
  const question = createInquiry({ body: 'Review the agreement' });
  try {
    await expect(delivery.deliver(target, question, () => true)).resolves.toEqual({ kind: 'delivered', parentTs: 'posted' });
    await expect(delivery.deliver(target, question, () => true)).resolves.toEqual({ kind: 'delivered' });
    expect(fail.mock.calls).toEqual([[true]]);
    expect(publish).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledOnce();
    expect(updateMessage).toHaveBeenCalledExactlyOnceWith({ channelId: 'C0DIR', parentTs: 'posted' }, expect.any(String), expect.any(Array));
    const binding = { channelId: 'C0DIR', parentTs: 'posted', target, questionId: question.id };
    await expect(new SlackInquiryBindings(directory, repositoryDirectory).find('C0DIR', 'posted')).resolves.toEqual(binding);
    await expect(bindings.save(binding)).rejects.toThrow('Slack inquiry is already bound');
  } finally { await delivery.close(); }
});

it('publishes a goal revision after synchronized cleanup fails on the revision and its publication marker', async () => {
  const directory = await root();
  const repositoryDirectory = join(directory, 'repo');
  const path = join(repositoryDirectory, '.takt', 'goals', goalId, 'goal.json');
  const goal = GoalSchema.parse(goalRecord());
  await writePrivateFile(path, JSON.stringify(goal));
  const files = new DaemonPersistedFiles(directory);
  const assignment = { kind: 'repository' as const, repositoryDirectory };
  vi.spyOn(DaemonRouting.prototype, 'resolve').mockResolvedValue(assignment);
  const accept = vi.fn<() => Promise<Admission>>().mockResolvedValue({ kind: 'accepted', eventId: 'revision', operationId: 'revision', acceptedSequence: 1 });
  const revision = failTemporaryCleanupOf(path);
  const saved = await files.reviseGoal(repositoryDirectory, {
    proposalId: randomUUID(), proposalRevision: 1, directorConversationId: conversationId({ kind: 'daemon' }),
    managerId: conversationId(assignment), approvedAt: '2026-12-09T00:00:00.000Z',
    goalRevision: { goalId, baseVersion: 1, previous: goalAgreement(goal), reason: 'New agreement' },
    agreement: { ...goalAgreement(goal), objective: 'Revised agreement' },
  }, signal());
  expect(revision.fail.mock.calls).toEqual([[true]]);
  expect(revision.publish).toHaveBeenCalledOnce();
  expect(saved).toMatchObject({ acceptanceCriteriaVersion: 2, definitionHistory: [{ notificationPending: true }] });
  const publication = failTemporaryCleanupOf(path);
  const published = await publishGoalRevisions(directory, repositoryDirectory, saved, { accept });
  await publishGoalRevisions(directory, repositoryDirectory, published, { accept });
  expect(accept).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: expect.objectContaining({ kind: 'goal_revised', goalId, version: 2 }) }));
  expect(publication.fail.mock.calls).toEqual([[true]]);
  expect(publication.publish).toHaveBeenCalledOnce();
  expect(published.definitionHistory?.[0]?.notificationPending).toBeUndefined();
  await expect(files.readGoal(repositoryDirectory, goalId)).resolves.toEqual(published);
});

it('finishes goal answer publication and saves one failure notice despite synchronized cleanup failures', async () => {
  const directory = await root();
  const repositoryDirectory = join(directory, 'repo');
  const path = join(repositoryDirectory, '.takt', 'goals', goalId, 'goal.json');
  const question = { ...answerInquiry(createInquiry({ body: 'Accept the proposal?' }), { text: 'Yes' }, 'tui', 'human'),
    answerPublicationPending: true as const };
  await writePrivateFile(path, JSON.stringify({ ...goalRecord(), questions: [question] }));
  const answer = failTemporaryCleanupOf(path);
  const onError = vi.fn();
  await publishPendingGoalAnswers(directory, [{ repositoryDirectory, goalId, question }], onError);
  expect(answer.fail.mock.calls).toEqual([[true]]);
  expect(answer.publish).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
  const files = new DaemonPersistedFiles(directory);
  expect((await files.readGoal(repositoryDirectory, goalId))?.questions?.[0]?.answerPublicationPending).toBeUndefined();
  expect(await readdir(await files.inboxDirectory(repositoryDirectory))).toHaveLength(1);
  const failure = failTemporaryCleanupOf(path);
  const operationId = randomUUID();
  await files.saveTurnFailure(repositoryDirectory, goalId, operationId, 'Failure detail', 'en');
  await files.saveTurnFailure(repositoryDirectory, goalId, operationId, 'Failure detail', 'en');
  expect(failure.fail.mock.calls).toEqual([[true]]);
  expect(failure.publish).toHaveBeenCalledOnce();
  expect((await files.readGoal(repositoryDirectory, goalId))?.notifications)
    .toEqual([expect.objectContaining({ id: operationId })]);
});

it('returns successful daemon ownership registration after synchronized cleanup fails', async () => {
  const directory = await root();
  const owner = { pid: process.pid, identity: { startTime: 'test' }, version: 'test', cliPath: '/cli' };
  const { fail, publish } = failTemporaryCleanupOf(join(directory, 'daemon.json'));
  await expect(registerDaemonOwner(directory, owner, io())).resolves.toBe(true);
  await expect(readDaemonOwner(directory)).resolves.toEqual(owner);
  await expect(registerDaemonOwner(directory, owner, io())).resolves.toBe(false);
  expect(fail.mock.calls).toEqual([[true]]);
  expect(publish).toHaveBeenCalledOnce();
});

it('completes a Manager GitHub account save after synchronized cleanup fails', async () => {
  const directory = await root();
  const { fail, publish } = failTemporaryCleanupOf(join(directory, 'config.yaml'));
  const managerId = `manager-${'a'.repeat(64)}`;
  const measured = vi.fn();
  await saveManagerGithubAccount(directory, managerId, 'test-account', signal(), (write) => { measured(); return write(); });
  await expect(readManagerGithubAccounts(directory)).resolves.toEqual({ [managerId]: 'test-account' });
  expect(fail.mock.calls).toEqual([[true]]);
  expect(publish).toHaveBeenCalledOnce();
  expect(measured).toHaveBeenCalledOnce();
});

it.each(['.gitignore', 'images.json'] as const)('prepares and releases an image despite synchronized %s cleanup failures', async (name) => {
  const directory = await root();
  const owner = randomUUID();
  const source = await createSessionImageAttachmentStore(directory).saveImage(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png');
  const store = new ConversationImageStore(directory, id);
  const prepare = failTemporaryCleanupOf(join(store.directory, name), { publication: name === 'images.json' ? 2 : 1 });
  const images = new ManagerImageAttachments({ hasImageReference: async () => false });
  const reference = await images.prepare(directory, id, owner, source.tempPath);
  expect(prepare.fail.mock.calls).toEqual([[true]]);
  expect((await store.read()).images).toEqual([expect.objectContaining({ id: reference.id, owner })]);
  expect(await readFile(reference.path)).toHaveLength(8);
  const release = failTemporaryCleanupOf(join(store.directory, 'images.json'));
  await images.release(directory, id, owner);
  expect(release.fail.mock.calls).toEqual([[true]]);
  expect(await store.read()).toEqual({ images: [], lastIndex: 1 });
  await expect(stat(reference.path)).rejects.toMatchObject({ code: 'ENOENT' });
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  injection.beforeSync = undefined; injection.afterRename = undefined; injection.renameFailure = false; injection.afterRenameFailure = false; injection.lockReleaseFailures = 0; injection.unlinkBeforeOpen = undefined;
  injection.eventDirectorySyncFailure = false; injection.eventUnlinkFailure = undefined;
  injection.directorySyncFailure = undefined;
  injection.afterDirectorySync = undefined; injection.beforeTemporaryUnlink = undefined;
  injection.temporaryUnlinkFailure = false; injection.afterTemporaryUnlink = undefined;
  injection.toolReadBytes = 0; injection.failToolRead = false;
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});

it('keeps a new-file conflict separate from a temporary cleanup failure', async () => {
  const directory = await root();
  const target = join(directory, 'existing.yaml');
  await writeFile(target, 'existing');
  injection.temporaryUnlinkFailure = true;
  await expect(writePrivateFile(target, 'replacement', undefined, {
    directoryExists: true, overwrite: false, reportPublication: true,
  })).rejects.toMatchObject({ published: false, cause: { code: 'EEXIST' }, cleanupError: { code: 'EIO' } });
  expect(await readFile(target, 'utf8')).toBe('existing');
});

it('preserves the cleanup failure for a direct private-file write', async () => {
  const directory = await root();
  const target = join(directory, 'direct.yaml');
  const { fail } = failTemporaryCleanupOf(target);
  await expect(writePrivateFile(target, 'saved')).rejects.toMatchObject({ code: 'EIO' });
  expect(fail.mock.calls).toEqual([[true]]);
  expect(await readFile(target, 'utf8')).toBe('saved');
});

it('returns the saved version after committed cleanup failures in conversation creation and save', async () => {
  const directory = await root();
  const store = new ConversationStateStore(directory);
  const path = join(directory, 'conversations', `${id}.json`);
  const createCleanup = failTemporaryCleanupOf(path);
  const created = await store.create(record());
  expect(createCleanup.fail.mock.calls).toEqual([[true]]);
  expect(created.version).toBe(0);
  expect((await store.read(id))?.state.version).toBe(0);

  const saveCleanup = failTemporaryCleanupOf(path);
  const change = { operationId: 'save-session', expectedVersion: 0, session: { provider: 'codex', model: 'new', sessionId: 'session' } };
  await expect(store.save(turn, change, signal())).resolves.toEqual({ kind: 'state_saved', version: 1, duplicate: false });
  expect(saveCleanup.fail.mock.calls).toEqual([[true]]);
  expect(saveCleanup.publish).toHaveBeenCalledOnce();
  const reader = new ConversationStateStore(directory);
  expect((await reader.read(id))?.state).toMatchObject({ version: 1, session: change.session });
  await expect(reader.save(turn, change, signal())).resolves.toEqual({ kind: 'state_saved', version: 1, duplicate: true });
  await expect(reader.save(turn, { ...change, operationId: 'stale-save' }, signal())).resolves.toMatchObject({ kind: 'error', code: 'version_conflict' });
  expect((await reader.read(id))?.state).toMatchObject({ version: 1, session: change.session });
});

it('cancels conversation creation before publication and permits a later retry', async () => {
  const directory = await root(); const store = new ConversationStateStore(directory); const controller = new AbortController();
  injection.beforeSync = async () => { controller.abort(); };
  await expect(store.create(record(), controller.signal)).rejects.toThrow();
  expect(await store.read(id)).toBeUndefined();
  expect((await readdir(join(directory, 'conversations'))).some((name) => name.endsWith('.tmp'))).toBe(false);
  injection.beforeSync = undefined;
  await store.create(record());
  expect((await store.read(id))?.record).toEqual(record());
});

it('stops a conversation creation waiting for its storage lock when its request is cancelled', async () => {
  const directory = await root(); await ensurePrivateDirectory(join(directory, 'conversations'));
  const path = join(directory, 'conversations', `${id}.json.lock`);
  const unlock = await new FileAsyncLock().acquire(path, io());
  const attempted = deferred<void>(); const acquire = FileAsyncLock.prototype.acquire;
  vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function(this: FileAsyncLock, ...args) {
    attempted.resolve(); return acquire.apply(this, args);
  });
  const store = new ConversationStateStore(directory); const controller = new AbortController();
  const rejected = expect(store.create(record(), controller.signal)).rejects.toThrow();
  try {
    await attempted.promise; controller.abort(); await rejected;
    expect(await store.read(id)).toBeUndefined();
  } finally { await unlock(); }
});

async function patrolRecords(directory: string) {
  const { FilePatrolRecords } = await import('../infra/daemon/patrolRecords.js');
  return new FilePatrolRecords(directory);
}

it('saves a conversation larger than 12 MiB, reloads it in a new store, and keeps saving it', async () => {
  const directory = await root();
  await new ConversationStateStore(directory).create(record());
  const interruptedMessage = 'm'.repeat(13 * 1024 * 1024);
  await expect(new ConversationStateStore(directory).save(turn, { operationId: 'large-save', expectedVersion: 0, interruptedMessage }, signal()))
    .resolves.toMatchObject({ kind: 'state_saved', version: 1 });
  const reloaded = new ConversationStateStore(directory);
  expect((await reloaded.read(id))?.state.interruptedMessage).toBe(interruptedMessage);
  await expect(reloaded.save(turn, { operationId: 'session-save', expectedVersion: 1,
    session: { provider: 'codex', model: null, sessionId: 'saved-session' } }, signal())).resolves.toMatchObject({ kind: 'state_saved', version: 2 });
  const records = [];
  for await (const value of new ConversationStateStore(directory).iterate()) records.push(value);
  expect(records).toMatchObject([{ id, interruptedMessage, sessionId: 'saved-session' }]);
});

it('saves a turn result larger than 16 MiB and restores it as a pending settlement', async () => {
  const directory = await root();
  const store = new FileEventStore(directory);
  const accepted = event('large-result', 1);
  await store.accept(accepted);
  const message = 'r'.repeat(17 * 1024 * 1024);
  const saved: TurnResult = { ...result(accepted), outcome: { kind: 'completed', result: { kind: 'reply', message } } };
  await store.markStarted(accepted.eventId, saved);
  await store.saveResult(accepted.eventId, saved);
  const restored = await new FileEventStore(directory).restore();
  const pending = [];
  for await (const value of restored.pending) pending.push(value);
  expect(pending).toEqual([{ state: 'settling', event: accepted, result: saved }]);
});

it('reads back a saved director notification larger than 1 MiB and recognizes its duplicate', async () => {
  const directory = await root();
  const notifications = new DaemonNotifications(directory);
  const notification = { id: 'large-notification', message: 'n'.repeat(2 * 1024 * 1024) };
  expect(await notifications.save(notification, signal())).toBe(true);
  const saved = [];
  for await (const value of new DaemonNotifications(directory).iterate()) saved.push(value);
  expect(saved).toEqual([notification]);
  expect(await new DaemonNotifications(directory).save(notification, signal())).toBe(false);
});

it('reports a newly saved notification after its rename acknowledgement is lost', async () => {
  const directory = await root();
  const notifications = new DaemonNotifications(directory);
  const notification = { id: 'published-notification', message: 'Result ready' };
  const published = vi.fn();
  injection.afterRename = published;
  injection.afterRenameFailure = true;

  expect(await notifications.save(notification, signal())).toBe(true);
  const saved = [];
  for await (const value of new DaemonNotifications(directory).iterate()) saved.push(value);
  expect(saved).toEqual([notification]);
  expect(await notifications.save(notification, signal())).toBe(false);
  expect(published).toHaveBeenCalledOnce();
});

it('keeps state-only snapshots available when display message history is unreadable', async () => {
  const directory = await root(); const f = toolOwner(directory); await f.store.create(record());
  await writePrivateFile(join(directory, 'daemon-events', 'invalid.json'), '{');
  const snapshot = await f.owner.snapshot(id, { toolHistory: false });
  expect(snapshot.turnState.version).toBe(0);
  snapshot.cancel();
  await expect(f.owner.snapshot(id, { toolHistory: true })).rejects.toThrow();
});

describe('durable manager patrol timestamps', () => {
  it('returns no timestamp for a repository that has never been patrolled', async () => {
    const records = await patrolRecords(await root());
    await expect(records.read('/workspace/a/service')).resolves.toBeUndefined();
  });

  it('restores a repository timestamp after recreating the file store', async () => {
    const directory = await root();
    const records = await patrolRecords(directory);
    await records.write('/workspace/a/service', 1793923200000);
    const restored = await patrolRecords(directory);
    await expect(restored.read('/workspace/a/service')).resolves.toBe(1793923200000);
    const names = await readdir(join(directory, 'daemon-patrols'));
    expect(names).toHaveLength(1);
    if (process.platform !== 'win32') {
      expect((await stat(join(directory, 'daemon-patrols', names[0]!))).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps timestamps separate for repositories with the same final directory name', async () => {
    const directory = await root();
    const records = await patrolRecords(directory);
    await records.write('/workspace/a/service', 1793923200000);
    await records.write('/workspace/b/service', 1793925000000);
    const restored = await patrolRecords(directory);
    await expect(restored.read('/workspace/a/service')).resolves.toBe(1793923200000);
    await expect(restored.read('/workspace/b/service')).resolves.toBe(1793925000000);
  });

  it.each(['{', '{"lastQueued":"not-a-timestamp"}'])('reports an invalid saved patrol timestamp (%s)', async (content) => {
    const directory = await root();
    const key = createHash('sha256').update('/workspace/a/service').digest('hex');
    await writePrivateFile(join(directory, 'daemon-patrols', `${key}.json`), content);
    const records = await patrolRecords(directory);
    await expect(records.read('/workspace/a/service')).rejects.toThrow();
  });
});

describe('daemon event storage deadlines', () => {
  function holdEventLock(directory: string) {
    return new FileAsyncLock().acquire(join(directory, 'daemon-events', '.lock'), io());
  }

  async function savedEvents(directory: string) {
    const records = [];
    for await (const value of (await new FileEventStore(directory).restore()).pending) records.push(value.event);
    return records;
  }

  it('saves after a ten-second lock wait and logs wait and write times without event content', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const eventDirectory = join(directory, 'daemon-events');
    const unlock = await holdEventLock(directory);
    const logger = new DaemonLogger(directory);
    const restoreLog = installDaemonErrorLog((message) => logger.write('error', message), (message) => logger.write('info', message));
    const privateWords = ['fixture-private-payload', 'fixture-private-detail'];
    const input = event('slow-save', 1, privateWords.join(' '));
    injection.beforeSync = async (path) => {
      if (dirname(path) === eventDirectory) vi.advanceTimersByTime(125);
    };

    try {
      const save = new FileEventStore(directory).accept(input);
      void save.catch(() => undefined);
      try { await vi.advanceTimersByTimeAsync(10_000); }
      finally { await unlock(); }
      await expect(save).resolves.toEqual({ kind: 'stored' });
      expect(await savedEvents(directory)).toEqual([input]);
    } finally {
      restoreLog();
      await logger.close();
    }

    const logDirectory = join(directory, 'daemon-logs');
    const messages = await Promise.all((await readdir(logDirectory)).map(async (file) => {
      const entry = JSON.parse(await readFile(join(logDirectory, file), 'utf8')) as { message: string };
      return entry.message;
    }));
    expect(messages.some((message) => /\b(?:lockWaitMs|waitMs)"?\s*[:=]\s*10000\b/i.test(message)
      && /\bwriteMs"?\s*[:=]\s*125\b/i.test(message))).toBe(true);
    for (const message of messages) {
      for (const word of privateWords) expect(message.toLowerCase()).not.toContain(word);
    }
  });

  it.each([
    { heldFor: 30_000, backoff: 1_000 },
    { heldFor: 61_000, backoff: 3_000 },
  ])('stores the event once after releasing the lock at $heldFor ms and retrying after $backoff ms', async ({ heldFor, backoff }) => {
    vi.useFakeTimers();
    const directory = await root();
    const unlock = await holdEventLock(directory);
    const hadBeenPublished = vi.fn();
    const log = vi.fn(async (_message: string) => {});
    const restoreLog = installDaemonErrorLog(log, log);
    const started = Date.now();
    const input = event('retried-save', 1);
    injection.afterRename = () => hadBeenPublished(Date.now() - started);

    try {
      const save = new FileEventStore(directory).accept(input);
      void save.catch(() => undefined);
      try { await vi.advanceTimersByTimeAsync(heldFor); }
      finally { await unlock(); }
      await vi.advanceTimersByTimeAsync(backoff - 1);
      expect(hadBeenPublished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await expect(save).resolves.toEqual({ kind: 'stored' });
      expect(hadBeenPublished.mock.calls).toEqual([[heldFor + backoff]]);
      expect(await savedEvents(directory)).toEqual([input]);
      expect(log.mock.calls.some(([message]) => /\b(?:lockWaitMs|waitMs)"?\s*[:=]\s*30000\b/i.test(message)
        && /\bwriteMs"?\s*[:=]\s*0\b/i.test(message))).toBe(true);
    } finally { restoreLog(); }
  }, 10_000);

  it('returns the deadline error after three attempts without publishing an event', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const unlock = await holdEventLock(directory);
    const finished = vi.fn();
    const save = new FileEventStore(directory).accept(event('exhausted-save', 1));
    void save.then(finished, finished);
    try {
      await vi.advanceTimersByTimeAsync(93_999);
      expect(finished).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(finished).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        name: 'TimeoutError', message: 'I/O deadline exceeded',
      }));
      expect(await readdir(join(directory, 'daemon-events'))).toEqual(['.lock']);
    } finally { await unlock(); }
    expect(await savedEvents(directory)).toEqual([]);
  });

  it('keeps later events from publishing ahead of an event waiting to retry', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const unlock = await holdEventLock(directory);
    const store = new FileEventStore(directory);
    const earlier = event('earlier-save', 1);
    const later = event('later-save', 2);
    const published: string[] = [];
    injection.afterRename = (path) => {
      if (dirname(path) === join(directory, 'daemon-events')) published.push(basename(path));
    };

    const first = store.accept(earlier);
    void first.catch(() => undefined);
    await vi.advanceTimersByTimeAsync(29_999);
    const second = store.accept(later);
    const receipts = Promise.allSettled([first, second]);
    try { await vi.advanceTimersByTimeAsync(1); }
    finally { await unlock(); }
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await receipts).toEqual([
      { status: 'fulfilled', value: { kind: 'stored' } },
      { status: 'fulfilled', value: { kind: 'stored' } },
    ]);
    expect(published).toEqual([earlier, later].map((input) => `${createHash('sha256').update(input.eventId).digest('hex')}.json`));
    const history = await new FileEventStore(directory).readTurns(earlier.conversationId);
    expect(history.map((entry) => entry.operationId)).toEqual([earlier.operationId, later.operationId]);
  }, 10_000);

  it('keeps a delegated result ahead of later events when its first write fails with EIO', async () => {
    const directory = await root();
    const eventDirectory = join(directory, 'daemon-events');
    const store = new FileEventStore(directory);
    const directorId = conversationId({ kind: 'daemon' });
    const delegated: AcceptedEvent = { ...event('delegated-result', 1), conversationId: directorId, source: 'daemon', lane: 'other',
      event: { kind: 'manager_result', managerId: id, operationId: 'delegated-turn', outcome: 'completed' } };
    const later = { ...event('later-message', 2), conversationId: directorId };
    const failed = deferred<void>();
    const published: string[] = [];
    const failWrite = vi.fn(async () => {
      failed.resolve();
      throw Object.assign(new Error('Delegated result sync failed'), { code: 'EIO' });
    });
    injection.beforeSync = async (path) => {
      if (dirname(path) !== eventDirectory) return;
      injection.beforeSync = undefined;
      await failWrite();
    };
    injection.afterRename = (path) => { if (dirname(path) === eventDirectory) published.push(basename(path)); };

    const first = store.accept(delegated);
    void first.then(() => failed.resolve(), failed.reject);
    await failed.promise;
    await expect(Promise.all([first, store.accept(later)])).resolves.toEqual([{ kind: 'stored' }, { kind: 'stored' }]);
    expect(failWrite).toHaveBeenCalledOnce();
    expect(published).toEqual([delegated, later].map(({ eventId }) => `${createHash('sha256').update(eventId).digest('hex')}.json`));
    expect((await savedEvents(directory)).sort((left, right) => left.acceptedSequence - right.acceptedSequence)).toEqual([delegated, later]);
  }, 10_000);

  it('keeps a settled result when releasing its lock fails once with EIO', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const input = event('release-after-settlement', 1);
    const saved = result(input);
    await store.accept(input);
    await store.markStarted(input.eventId, saved);
    await store.saveResult(input.eventId, saved);
    const published = vi.fn();
    injection.afterRename = published;
    injection.lockReleaseFailures = 1;

    await store.markSettled(input.eventId, saved);
    expect(injection.lockReleaseFailures).toBe(0);
    expect(published).toHaveBeenCalledOnce();
    expect(await new FileEventStore(directory).readTurns(input.conversationId))
      .toMatchObject([{ operationId: input.operationId, outcome: saved.outcome }]);
  });

  it('retries an expired event write after cleaning up its unpublished file', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const eventDirectory = join(directory, 'daemon-events');
    const input = event('expired-before-publication', 1);
    const firstWrite = deferred<'cleaned' | 'published'>();
    const published = vi.fn();
    let synced = 0;
    injection.beforeSync = async (path) => {
      if (dirname(path) === eventDirectory && ++synced === 1) vi.advanceTimersByTime(30_000);
    };
    injection.afterTemporaryUnlink = (path) => {
      if (dirname(path) === eventDirectory) firstWrite.resolve('cleaned');
    };
    injection.afterRename = (path) => {
      if (dirname(path) !== eventDirectory) return;
      published();
      firstWrite.resolve('published');
    };

    const save = new FileEventStore(directory).accept(input);
    void save.catch(firstWrite.reject);
    const firstOutcome = await firstWrite.promise;
    await vi.advanceTimersByTimeAsync(1_000);
    const outcome = await save.then((value) => ({ value }), (error: unknown) => ({ error }));
    expect(firstOutcome).toBe('cleaned');
    expect(outcome).toEqual({ value: { kind: 'stored' } });
    expect(published).toHaveBeenCalledTimes(1);
    expect(await savedEvents(directory)).toEqual([input]);
  }, 10_000);

  it('returns the original success when an event crosses its deadline after publication', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const input = event('already-published', 1);
    const published = vi.fn();
    injection.afterRename = (path) => {
      if (dirname(path) !== join(directory, 'daemon-events')) return;
      published();
      vi.advanceTimersByTime(30_001);
    };

    await expect(new FileEventStore(directory).accept(input)).resolves.toEqual({ kind: 'stored' });
    expect(published).toHaveBeenCalledTimes(1);
    expect(await savedEvents(directory)).toEqual([input]);
  }, 10_000);

  it('runs Director registration only once after retrying lock acquisition', async () => {
    vi.useFakeTimers();
    const store = new FileEventStore(await root());
    const operationId = 'registration-retry';
    const entered = deferred<void>();
    const release = deferred<void>();
    const holder = store.withDirectorRegistrationLock(operationId, signal(), async () => {
      entered.resolve();
      await release.promise;
    });
    void holder.catch(entered.reject);
    await entered.promise;
    const register = vi.fn(async () => {
      vi.advanceTimersByTime(30_001);
      return { goalId };
    });
    const registration = store.withDirectorRegistrationLock(operationId, signal(), register);
    void registration.catch(() => undefined);

    try { await vi.advanceTimersByTimeAsync(30_000); }
    finally { release.resolve(); await holder; }
    await vi.advanceTimersByTimeAsync(999);
    expect(register).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(registration).resolves.toEqual({ goalId });
    expect(register).toHaveBeenCalledTimes(1);
  }, 10_000);
});

describe('durable daemon event storage', () => {
  it('reads queued and completed director delegations in acceptance order across clear and restart', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const requests = Array.from({ length: 8 }, (_, index) => directorRequest(`request-${index}`, index + 1));
    const [first, ...rest] = requests;
    const clear = { ...event('clear', 9, '/clear'), conversationId: conversationId({ kind: 'daemon' }) };
    const reply = '確認済み 📝 "#2043"\n'.repeat(900);
    for (const request of [...requests, clear]) await store.accept(request);
    await settle(store, first!, { kind: 'completed', result: { kind: 'reply', message: reply } });
    await settle(store, clear, { kind: 'completed', result: { kind: 'notice', message: 'cleared' } });

    const reopened = new FileEventStore(directory);
    const before = await reopened.readDirectorDelegations(0, 2, undefined, signal());
    const after = await reopened.readDirectorDelegations(2, 10, undefined, signal());
    expect(before.totalCount).toBe(8);
    expect([...before.entries, ...after.entries].map(({ operationId }) => operationId)).toEqual(requests.map(({ operationId }) => operationId));
    expect(before.entries[0]).toMatchObject({ state: 'settled', outcome: 'reply', replyBytes: Buffer.byteLength(reply) });
    expect(before.entries[0]!.replyPreview).toBeTruthy();
    expect(reply.startsWith(before.entries[0]!.replyPreview!)).toBe(true);
    expect(before.entries[1]).toMatchObject({ state: 'queued', replyBytes: null });
    expect(await reopened.readDirectorDelegation(first!.operationId, signal())).toMatchObject({ reply });
    expect((await reopened.readDirectorDelegations(0, 2, rest[0]!.conversationId, signal())).entries)
      .toMatchObject([{ operationId: rest[0]!.operationId }]);
    expect(await reopened.readDirectorDelegation(clear.operationId, signal())).toBeUndefined();
  });

  it('keeps other saved result candidates when an indexed event disappears after refresh', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const requests = [directorRequest('vanished', 1), directorRequest('kept', 2)];
    for (const request of requests) {
      await store.accept(request);
      await settle(store, request, { kind: 'completed', result: { kind: 'reply', message: request.eventId } });
    }
    const candidates = requests.map(({ operationId, conversationId }) => ({ operationId, managerId: conversationId }));
    expect(await store.readPendingDirectorResults(candidates, signal())).toEqual(candidates);
    injection.unlinkBeforeOpen = `${createHash('sha256').update(requests[0]!.eventId).digest('hex')}.json`;
    expect(await store.readPendingDirectorResults(candidates, signal())).toEqual([candidates[1]]);
    expect(await store.readDirectorDelegation(candidates[0]!.operationId, signal())).toBeUndefined();
  });

  it('reads legacy manager result notification files and deduplicates a replay independently of the old clear epoch', async () => {
    const directory = await root();
    const notices = new DaemonNotifications(directory);
    const id = managerResultNotificationId('legacy-delegation');
    const key = createHash('sha256').update(id).digest('hex');
    const message = 'Legacy manager result';
    await writePrivateFile(join(directory, 'director-notifications', `${key}.json`), JSON.stringify({ id, message, clearOperationId: 'old-clear' }));
    await expect(notices.save({ id, message }, signal())).resolves.toBe(false);
    expect(await notices.read(id)).toEqual({ id, message, recordedAt: expect.any(String) });
  });

  it('recovers visible messages in acceptance order even after settlement, excluding hidden messages and failed admissions', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const first = event('first message', 1); const second = event('second message', 2);
    await store.accept(second); await store.accept(first);
    const finished = result(first);
    await store.markStarted(first.eventId, finished);
    const expected = [first, second].map((entry) => ({ operationId: entry.operationId, message: entry.event.kind === 'human_command' && entry.event.command.kind === 'message' ? entry.event.command.text : '', acceptedSequence: entry.acceptedSequence, pending: entry.eventId !== first.eventId }));
    expect((await store.readTurns(first.conversationId)).filter((turn) => turn.message !== undefined)).toEqual(expected);
    await store.saveResult(first.eventId, finished); await store.markSettled(first.eventId, finished);
    const settled = expected.map((turn) => turn.operationId === first.operationId ? { ...turn, outcome: finished.outcome } : turn);
    await store.accept({ ...event('hidden', 3), event: { kind: 'human_command', command: { kind: 'message', text: 'hidden', display: false }, speaker: { namespace: 'test', id: 'human' } } });
    await store.accept({ ...event('another conversation', 4), conversationId: 'another' });
    injection.afterRenameFailure = true;
    await expect(store.accept(event('rejected', 5))).rejects.toThrow();
    expect((await store.readTurns(first.conversationId)).filter((turn) => turn.message !== undefined)).toEqual(settled);
    const restarted = new FileEventStore(directory);
    await restarted.restore();
    expect((await restarted.readTurns(first.conversationId)).filter((turn) => turn.message !== undefined)).toEqual(settled);
  });

  it.each(['restore', 'manager', 'delegation'] as const)('keeps the event lock available while loading settled history for %s', async (operation) => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const input = directorRequest('original', 1);
    await writer.accept(input);
    await settle(writer, input, { kind: 'interrupted' });
    const reader = new FileEventStore(directory);
    if (operation === 'manager') await reader.restore();
    const path = join(directory, 'daemon-events', `${createHash('sha256').update(input.eventId).digest('hex')}.json`);
    const read = privateFiles.readEntirePrivateFile;
    const entered = deferred<void>();
    const resume = deferred<void>();
    vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (file) => {
      if (file === path) { entered.resolve(); await resume.promise; }
      return read(file);
    });
    const pending = operation === 'restore' ? reader.restore()
      : operation === 'manager' ? reader.readTurns(input.conversationId)
        : reader.readDirectorDelegation(input.operationId, signal());
    try {
      await entered.promise;
      const release = await new FileAsyncLock().acquire(join(directory, 'daemon-events', '.lock'), { ...io(), failIfLocked: true });
      await release();
    } finally { resume.resolve(); await pending; }
  });

  it('shares an incomplete event index between list and get and retries a failed second batch outside the lock', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const requests = Array.from({ length: 9 }, (_, index) => directorRequest(`request-${index}`, index + 1));
    for (const request of requests) {
      await writer.accept(request);
      await settle(writer, request, { kind: 'interrupted' });
    }
    const reader = new FileEventStore(directory);
    const entered = deferred<void>();
    const resume = deferred<void>();
    const failure = new Error('Second batch read failed');
    const read = privateFiles.readEntirePrivateFile;
    let reads = 0;
    let failedPath: string | undefined;
    let retryOutsideLock = false;
    vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (file) => {
      if (++reads === 9) {
        failedPath = file;
        entered.resolve();
        await resume.promise;
        throw failure;
      }
      if (file === failedPath && !retryOutsideLock) {
        const release = await new FileAsyncLock().acquire(join(directory, 'daemon-events', '.lock'), { ...io(), failIfLocked: true });
        await release();
        retryOutsideLock = true;
      }
      return read(file);
    });

    const list = reader.readDirectorDelegations(0, 9, undefined, signal());
    await entered.promise;
    const get = reader.readDirectorDelegation(requests[0]!.operationId, signal());
    const results = Promise.allSettled([list, get]);
    resume.resolve();
    expect(await results).toEqual([{ status: 'rejected', reason: failure }, { status: 'rejected', reason: failure }]);
    expect((await reader.readDirectorDelegations(0, 9, undefined, signal())).totalCount).toBe(9);
    expect(retryOutsideLock).toBe(true);
    expect(await reader.readDirectorDelegation(requests[0]!.operationId, signal())).toMatchObject({ state: 'settled' });
  });

  it('reports recovery progress outside the event lock, including a batch without settled events', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const requests = Array.from({ length: 9 }, (_, index) => directorRequest(`history-${index}`, index + 1));
    const fileKey = (input: AcceptedEvent) => createHash('sha256').update(input.eventId).digest('hex');
    requests.sort((left, right) => fileKey(left).localeCompare(fileKey(right)));
    const queued = requests.at(-1)!;
    for (const request of requests) {
      await writer.accept(request);
      if (request !== queued) await settle(writer, request, { kind: 'interrupted' });
    }

    const recordProgress = vi.fn(async () => {
      const release = await new FileAsyncLock().acquire(join(directory, 'daemon-events', '.lock'), { ...io(), failIfLocked: true });
      await release();
    });
    const restored = await new FileEventStore(directory).restore(recordProgress);
    expect(restored.lastAcceptedSequence).toBe(9);
    expect(recordProgress).toHaveBeenCalledTimes(2);
    const pending = [];
    for await (const entry of restored.pending) pending.push(entry);
    expect(pending).toEqual([{ state: 'queued', event: queued }]);
    expect(recordProgress).toHaveBeenCalledTimes(11);
  });

  it('revalidates prefetched settled history after a same-name replacement', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const input = event('original', 1);
    await writer.accept(input);
    await settle(writer, input, { kind: 'interrupted' });
    const path = join(directory, 'daemon-events', `${createHash('sha256').update(input.eventId).digest('hex')}.json`);
    const replacement = { ...input, operationId: 'replacement', acceptedSequence: 2 };
    const read = privateFiles.readEntirePrivateFile;
    let replaced = false;
    vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (file) => {
      const content = await read(file);
      if (file === path && !replaced) {
        replaced = true;
        await writePrivateFile(path, JSON.stringify({ state: 'queued', event: replacement }));
      }
      return content;
    });
    expect(await new FileEventStore(directory).readTurns(input.conversationId)).toEqual([
      { operationId: 'replacement', acceptedSequence: 2, message: 'original', pending: true },
    ]);
  });

  it('restores event indexes without retaining unopened Manager turn bodies', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const conversations = [id, conversationId({ kind: 'repository', repositoryDirectory: '/other' }), conversationId({ kind: 'daemon' })];
    for (const [index, conversation] of conversations.entries()) {
      const input = { ...event(`saved-${index}`, index + 1), conversationId: conversation };
      await writer.accept(input);
      await settle(writer, input, { kind: 'completed', result: { kind: 'reply', message: 'saved reply' } });
    }
    const reader = new FileEventStore(directory);
    await reader.restore();
    const retained = Reflect.get(reader, 'settledTurns') as Map<string, unknown>;
    expect(retained.size).toBe(1);
    expect(await reader.readTurns(id)).toHaveLength(1);
    expect(retained.size).toBe(1);
    expect(await reader.readTurns(conversations[2]!)).toHaveLength(1);
  });

  it('retains only the open Manager turns and releases them after the final owner leaves', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const input = { ...event('retained', 1), conversationId: id };
    await writer.accept(input);
    await settle(writer, input, { kind: 'completed', result: { kind: 'reply', message: 'saved reply' } });
    const reader = new FileEventStore(directory);
    await reader.restore();
    const histories = Reflect.get(reader, 'managerHistories') as Map<string, { turns: Map<string, unknown> }>;
    const first = reader.retainHistory(id);
    const second = reader.retainHistory(id);
    const expected = await reader.readTurns(id);
    const previous = histories.get(id)!;
    expect(previous.turns.size).toBe(1);
    first(); first();
    const reads = vi.spyOn(privateFiles, 'readEntirePrivateFile');
    expect(await reader.readTurns(id)).toEqual(expected);
    expect(reads).not.toHaveBeenCalled();
    second();
    expect(histories.size).toBe(0);
    expect(previous.turns.size).toBe(0);
    expect(await reader.readTurns(id)).toEqual(expected);
    expect(histories.size).toBe(0);
    expect(reads).toHaveBeenCalledOnce();
    const release = reader.retainHistory(id);
    expect(await reader.readTurns(id)).toEqual(expected);
    reads.mockClear();
    expect(await reader.readTurns(id)).toEqual(expected);
    expect(reads).not.toHaveBeenCalled();
    release();
    expect(histories.size).toBe(0);
  });

  it('does not repopulate released Manager turns when an old read finishes after reopening', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const input = { ...event('pending-read', 1), conversationId: id };
    await writer.accept(input);
    await settle(writer, input, { kind: 'completed', result: { kind: 'reply', message: 'saved reply' } });
    const reader = new FileEventStore(directory);
    await reader.restore();
    const histories = Reflect.get(reader, 'managerHistories') as Map<string, { turns: Map<string, unknown> }>;
    const releaseOld = reader.retainHistory(id);
    const previous = histories.get(id)!;
    const entered = deferred<void>();
    const pending = deferred<void>();
    const read = privateFiles.readEntirePrivateFile;
    const path = join(directory, 'daemon-events', `${createHash('sha256').update(input.eventId).digest('hex')}.json`);
    let pause = true;
    vi.spyOn(privateFiles, 'readEntirePrivateFile').mockImplementation(async (file) => {
      if (file === path && pause) { pause = false; entered.resolve(); await pending.promise; }
      return read(file);
    });
    const old = reader.readTurns(id);
    await entered.promise;
    releaseOld();
    expect(histories.size).toBe(0);
    const releaseNew = reader.retainHistory(id);
    const current = reader.readTurns(id);
    pending.resolve();
    expect(await old).toEqual(await current);
    expect(previous.turns.size).toBe(0);
    expect(histories.get(id)!.turns.size).toBe(1);
    releaseOld();
    expect(histories.get(id)!.turns.size).toBe(1);
    releaseNew();
    expect(histories.size).toBe(0);
  });

  it.each(['Director', 'Manager'] as const)('reuses settled %s turns from the durable index without reopening their files on snapshots', async (agent) => {
    const directory = await root();
    const targetId = agent === 'Director' ? conversationId({ kind: 'daemon' }) : id;
    const writer = new FileEventStore(directory);
    const first = { ...event('first', 1), conversationId: targetId };
    const second = { ...event('second', 2), conversationId: targetId };
    const outcome = { kind: 'completed', result: { kind: 'reply', message: 'saved reply' } } as const;
    await writer.accept(first);
    await writer.accept(second);
    await settle(writer, first, outcome);
    await settle(writer, second, outcome);

    const reader = new FileEventStore(directory);
    await reader.restore();
    const reads = vi.spyOn(privateFiles, 'readEntirePrivateFile');
    const expected = [first, second].map(({ operationId, eventId, acceptedSequence }) => ({
      operationId, message: eventId, acceptedSequence, pending: false, outcome,
    }));
    const release = agent === 'Manager' ? reader.retainHistory(targetId) : undefined;
    const firstRead = await reader.readTurns(targetId);
    expect(firstRead).toEqual(expected);
    if (agent === 'Director') expect(reads).not.toHaveBeenCalled();
    reads.mockClear();
    const returned = firstRead[0]?.outcome;
    if (returned?.kind !== 'completed' || returned.result.kind !== 'reply') throw new Error('Expected a saved reply');
    returned.result.message = 'changed by reader';
    expect(await reader.readTurns(targetId)).toEqual(expected);
    expect(reads).not.toHaveBeenCalled();
    release?.();
  });

  it.each(['Director', 'Manager'] as const)('observes another store settling an active %s turn and forgetting a removed settled turn', async (agent) => {
    const directory = await root();
    const targetId = agent === 'Director' ? conversationId({ kind: 'daemon' }) : id;
    const writer = new FileEventStore(directory);
    const input = { ...event('active', 1), conversationId: targetId };
    const output = result(input);
    await writer.accept(input);
    const reader = new FileEventStore(directory);
    const turn = { operationId: input.operationId, message: 'active', acceptedSequence: 1 };
    const release = agent === 'Manager' ? reader.retainHistory(targetId) : undefined;

    expect(await reader.readTurns(targetId)).toEqual([{ ...turn, pending: true }]);
    await writer.markStarted(input.eventId, output);
    expect(await reader.readTurns(targetId)).toEqual([{ ...turn, pending: false }]);
    await writer.saveResult(input.eventId, output);
    expect(await reader.readTurns(targetId)).toEqual([{ ...turn, pending: false }]);
    await writer.markSettled(input.eventId, output);
    expect(await reader.readTurns(targetId)).toEqual([{ ...turn, pending: false, outcome: output.outcome }]);

    const reads = vi.spyOn(privateFiles, 'readEntirePrivateFile');
    expect(await reader.readTurns(targetId)).toEqual([{ ...turn, pending: false, outcome: output.outcome }]);
    const path = join(directory, 'daemon-events', `${createHash('sha256').update(input.eventId).digest('hex')}.json`);
    await rm(path);
    expect(await reader.readTurns(targetId)).toEqual([]);
    expect(reads).not.toHaveBeenCalled();

    const replacement = { ...input, operationId: 'replacement', acceptedSequence: 2 };
    expect(await writer.accept(replacement)).toEqual({ kind: 'stored' });
    expect(await reader.readTurns(targetId)).toEqual([{
      ...turn, operationId: replacement.operationId, acceptedSequence: replacement.acceptedSequence, pending: true,
    }]);
    release?.();
  });

  it('readTurns does not read event files of other conversations', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const own = event('own message', 1);
    const other = { ...event('other message', 2), conversationId: 'another' };
    await store.accept(own); await store.accept(other);
    // Damage the other conversation's stored event after both events have
    // been indexed. Reading one conversation's turns must not depend on the
    // files of other conversations.
    const otherFile = join(directory, 'daemon-events', `${createHash('sha256').update(other.eventId).digest('hex')}.json`);
    await writeFile(otherFile, 'not json');
    const turns = await store.readTurns(own.conversationId);
    expect(turns.filter((turn) => turn.message !== undefined).map((turn) => turn.message)).toEqual(['own message']);
  });

  it('readTurns survives an indexed event file disappearing after a rollback in another instance', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const kept = event('kept message', 1);
    const vanished = event('vanished message', 2);
    await writer.accept(kept); await writer.accept(vanished);
    // A second instance indexes both events.
    const reader = new FileEventStore(directory);
    expect((await reader.readTurns(kept.conversationId)).filter((turn) => turn.message !== undefined)).toHaveLength(2);
    // The rollback in accept() unlinks the file after releasing the lock, so
    // an event file another instance has already indexed can disappear.
    const vanishedFile = join(directory, 'daemon-events', `${createHash('sha256').update(vanished.eventId).digest('hex')}.json`);
    await rm(vanishedFile);
    const turns = await reader.readTurns(kept.conversationId);
    expect(turns.filter((turn) => turn.message !== undefined).map((turn) => turn.message)).toEqual(['kept message']);
  });

  it('readTurns survives a new event reusing a vanished event sequence and request', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const kept = event('kept message', 1);
    const vanished = event('vanished message', 2);
    await writer.accept(kept); await writer.accept(vanished);
    const reader = new FileEventStore(directory);
    expect((await reader.readTurns(kept.conversationId)).filter((turn) => turn.message !== undefined)).toHaveLength(2);
    const vanishedFile = join(directory, 'daemon-events', `${createHash('sha256').update(vanished.eventId).digest('hex')}.json`);
    await rm(vanishedFile);
    // After the rollback a restarted instance re-accepts the same request
    // under a new event id, reusing the vanished event's sequence.
    const reaccepted = { ...event('reaccepted message', 2), eventId: 'reaccepted', requestId: vanished.requestId, operationId: 'operation-reaccepted' };
    await new FileEventStore(directory).accept(reaccepted);
    const turns = await reader.readTurns(kept.conversationId);
    expect(turns.filter((turn) => turn.message !== undefined).map((turn) => turn.message)).toEqual(['kept message', 'reaccepted message']);
  });

  it('readTurns survives an indexed event file disappearing between the refresh listing and the read', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const kept = event('kept message', 1);
    const vanished = event('vanished message', 2);
    await writer.accept(kept); await writer.accept(vanished);
    const reader = new FileEventStore(directory);
    expect((await reader.readTurns(kept.conversationId)).filter((turn) => turn.message !== undefined)).toHaveLength(2);
    // The rollback in accept() unlinks after releasing the lock, so the
    // unlink can land after refresh() has listed the file and before
    // readTurns() reads it. Remove the file at the moment the reader
    // opens it, which reproduces that interleaving.
    injection.unlinkBeforeOpen = `${createHash('sha256').update(vanished.eventId).digest('hex')}.json`;
    const turns = await reader.readTurns(kept.conversationId);
    expect(turns.filter((turn) => turn.message !== undefined).map((turn) => turn.message)).toEqual(['kept message']);
    // The index entry is dropped, so later reads keep working.
    expect((await reader.readTurns(kept.conversationId)).filter((turn) => turn.message !== undefined)).toHaveLength(1);
  });

  it('readTurns survives a new event file disappearing between the refresh listing and its indexing read', async () => {
    const directory = await root();
    const writer = new FileEventStore(directory);
    const kept = event('kept message', 1);
    await writer.accept(kept);
    const reader = new FileEventStore(directory);
    expect((await reader.readTurns(kept.conversationId)).filter((turn) => turn.message !== undefined)).toHaveLength(1);
    // Another instance accepts an event the reader has not indexed yet,
    // and its rollback unlink lands after the reader's refresh() listing
    // but before the indexing read of the new file.
    const vanished = event('vanished message', 2);
    await writer.accept(vanished);
    injection.unlinkBeforeOpen = `${createHash('sha256').update(vanished.eventId).digest('hex')}.json`;
    const turns = await reader.readTurns(kept.conversationId);
    expect(turns.filter((turn) => turn.message !== undefined).map((turn) => turn.message)).toEqual(['kept message']);
  });

  it('indexes retired PR retry observations and restores only unfinished settlement', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const states = ['queued', 'running', 'settling', 'settled'] as const;
    for (const [index, state] of states.entries()) {
      const input = { ...event(state, index + 1), lane: 'other' as const, source: 'watcher' as const,
        event: { kind: 'watch_observation' as const, observation: { kind: 'goal_pr_retry',
          targetId: goalId, generation: 'old', observedAt: '2026-11-03T00:00:00Z',
          repositoryDirectory: '/repo', goalId, failureId: 'failure', expectedSha: 'a'.repeat(40),
          reason: 'push failed', attempt: 1, maxAttempts: 3 } } };
      const path = join(directory, 'daemon-events', `${createHash('sha256').update(input.eventId).digest('hex')}.json`);
      const turn = { conversationId: input.conversationId, operationId: input.operationId, generation: 1 };
      const record = { state, event: input,
        ...(state === 'running' ? { turn } : {}),
        ...(state === 'settling' || state === 'settled' ? { result: { ...turn, event: input, outcome: { kind: 'interrupted' } } } : {}) };
      await writePrivateFile(path, JSON.stringify(record));
      await expect(store.accept(input as AcceptedEvent)).rejects.toThrow();
    }
    const restarted = new FileEventStore(directory);
    expect((await restarted.restore()).lastAcceptedSequence).toBe(4);
    await restarted.accept(event('active', 5));
    const restored = await restarted.restore();
    const pending = [];
    for await (const record of restored.pending) pending.push(record.event.eventId);
    expect(restored.lastAcceptedSequence).toBe(5);
    expect(pending).toHaveLength(2);
    expect(pending).toEqual(expect.arrayContaining(['active', 'settling']));
    for (const state of states) {
      const expected = { kind: 'duplicate', state: state === 'settling' ? 'settling' : 'settled' };
      await expect(restarted.accept(event(state, 6))).resolves.toMatchObject(expected);
      await expect(restarted.accept({ ...event(`duplicate-${state}`, 6), requestId: state })).resolves.toMatchObject(expected);
    }
    await expect(restarted.accept(event('sequence-conflict', 4))).rejects.toThrow('sequence');
    expect((await readdir(join(directory, 'daemon-events'))).filter((name) => name.endsWith('.json'))).toHaveLength(5);
  });

  it.each([
    { kind: 'project', projectDirectory: '/repo' },
    { kind: 'workspace', workspaceId: '650e8400-e29b-41d4-a716-446655440001' },
    { kind: 'global' },
  ] as const)('restores legacy permission answers in every lifecycle state (%j)', async (scope) => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const states = ['queued', 'running', 'settling', 'settled'] as const;
    const answers = states.map((state, index): AcceptedEvent => ({ ...event(state, index + 1),
      event: { kind: 'inquiry_answer', command: { kind: 'answer_question',
        questionId: '650e8400-e29b-41d4-a716-446655440001', target: { goalId, repositoryDirectory: '/repo' },
        answer: { decision: 'allow', scope: scope.kind }, source: 'tui' } },
    }));
    for (const [index, answer] of answers.entries()) {
      await store.accept(answer);
      if (index > 0) await store.markStarted(answer.eventId, result(answer));
      if (index > 1) await store.saveResult(answer.eventId, result(answer));
      if (index > 2) await store.markSettled(answer.eventId, result(answer));
    }
    for (const name of await readdir(join(directory, 'daemon-events'))) {
      if (!name.endsWith('.json')) continue;
      const path = join(directory, 'daemon-events', name);
      const saved = JSON.parse(await readFile(path, 'utf8'));
      saved.event.event.command.permission = { scope, sentence: 'Allow this operation' };
      if (saved.result) saved.result.event.event.command.permission = { scope, sentence: 'Allow this operation' };
      await writePrivateFile(path, JSON.stringify(saved));
    }

    const restarted = new FileEventStore(directory);
    const restored = await restarted.restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(restored.lastAcceptedSequence).toBe(4);
    expect(pending.map(({ state }) => state).sort()).toEqual(['queued', 'running', 'settling']);
    for (const answer of answers) {
      expect(await restarted.accept(answer)).toEqual({ kind: 'duplicate', event: answer, state: answer.eventId });
      const record = pending.find(({ event }) => event.eventId === answer.eventId);
      if (record) {
        expect(record.event).toEqual(answer);
        if (record.state === 'settling') expect(record.result).toEqual(result(answer));
      }
    }
  });

  it('opens the event history without executing old proposal operations', async () => {
    const directory = await root();
    const target = conversationId({ kind: 'repository', repositoryDirectory: '/repo' });
    for (const [index, kind] of (['approve_summary', 'dismiss_summary'] as const).entries()) {
      const accepted = { ...event(`legacy-${kind}`, index + 1), conversationId: target, event: {
        kind: 'human_command', speaker: { namespace: 'test', id: 'human' }, command: { kind, revision: 4 },
      } };
      const key = createHash('sha256').update(accepted.eventId).digest('hex');
      await writePrivateFile(join(directory, 'daemon-events', `${key}.json`), JSON.stringify({ state: 'queued', event: accepted }));
    }
    const restarted = new FileEventStore(directory);
    const restored = await restarted.restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(restored.lastAcceptedSequence).toBe(2);
    expect(pending).toEqual([]);
    await expect(restarted.hasGoalRegistration('/repo', goalId)).resolves.toBe(false);
  });

  it('rejects legacy permission fields on newly accepted answers', async () => {
    const store = new FileEventStore(await root());
    const answer = { ...event('new-answer', 1), event: { kind: 'inquiry_answer', command: {
      kind: 'answer_question', questionId: '650e8400-e29b-41d4-a716-446655440001',
      target: { goalId, repositoryDirectory: '/repo' }, answer: { decision: 'allow' },
      permission: { scope: { kind: 'global' }, sentence: 'Allow this operation' },
    } } };
    await expect(store.accept(answer as AcceptedEvent)).rejects.toThrow();
    const restored = await store.restore();
    expect(restored.lastAcceptedSequence).toBe(0);
  });

  it('restores queued, running, and settling records while excluding settled records', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    for (const [index, name] of ['queued', 'running', 'settling', 'settled'].entries()) await store.accept(event(name, index + 1));
    for (const name of ['running', 'settling', 'settled']) await store.markStarted(name, result(event(name, ['queued', 'running', 'settling', 'settled'].indexOf(name) + 1)));
    await store.saveResult('settling', result(event('settling', 3)));
    await store.saveResult('settled', result(event('settled', 4)));
    await store.markSettled('settled', result(event('settled', 4)));
    const restored = await new FileEventStore(directory).restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(restored.lastAcceptedSequence).toBe(4);
    expect(pending.map((value) => [value.event.eventId, value.state]).sort()).toEqual([['queued', 'queued'], ['running', 'running'], ['settling', 'settling']]);
    expect(pending.every((value) => value.event.event.kind === 'human_command' && value.event.event.agentOverrides?.model === 'test')).toBe(true);
  });

  it('deduplicates by event ID and conversation/request ID across restart, including settled events', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const accepted = event('original', 1);
    await store.accept(accepted);
    await store.markStarted(accepted.eventId, result(accepted));
    await store.saveResult(accepted.eventId, result(accepted));
    await store.markSettled(accepted.eventId, result(accepted));
    const restarted = new FileEventStore(directory);
    expect(await restarted.accept({ ...event('other', 2), requestId: 'original' })).toEqual({ kind: 'duplicate', event: accepted, state: 'settled' });
    expect(await restarted.accept({ ...accepted, requestId: 'other', acceptedSequence: 3 })).toEqual({ kind: 'duplicate', event: accepted, state: 'settled' });
  });

  it('serializes competing stores and keeps per-request overrides fixed', async () => {
    const directory = await root();
    const first = event('a', 1);
    const second = { ...event('b', 2), requestId: first.requestId };
    const results = await Promise.all([new FileEventStore(directory).accept(first), new FileEventStore(directory).accept(second)]);
    expect(results.map((value) => value.kind).sort()).toEqual(['duplicate', 'stored']);
    const restored = await new FileEventStore(directory).restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(pending).toHaveLength(1);
  });

  it('makes lifecycle retries idempotent and rejects a different result or generation', async () => {
    const store = new FileEventStore(await root());
    const input = event('a', 1);
    const outcome = result(input);
    await store.accept(input);
    await expect(store.markSettled('a', outcome)).rejects.toThrow();
    await store.markStarted('a', outcome);
    await store.markStarted('a', outcome);
    await expect(store.markStarted('a', { ...outcome, generation: 2 })).rejects.toThrow();
    await store.saveResult('a', outcome);
    await store.saveResult('a', outcome);
    await expect(store.saveResult('a', { ...outcome, outcome: { kind: 'failed', message: 'different' } })).rejects.toThrow();
    await store.markSettled('a', outcome);
    await store.markSettled('a', outcome);
  });

  it('reuses a start failure result only for the original event and generation', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const accepted = event('start-failure', 1);
    const failure: TurnResult = { ...result(accepted), outcome: { kind: 'failed', message: 'Start save failed' } };
    await store.accept(accepted);
    await expect(store.saveResultIfStarted(accepted.eventId, failure)).resolves.toBe(false);
    await expect(store.saveResultAfterStartFailure(accepted.eventId, {
      ...failure, outcome: { kind: 'completed', result: { kind: 'reply', message: 'No turn ran' } },
    })).rejects.toThrow();
    await store.markStarted(accepted.eventId, failure);

    await expect(store.saveResultAfterStartFailure(accepted.eventId, { ...failure, operationId: 'other' })).rejects.toThrow();
    await expect(store.saveResultAfterStartFailure(accepted.eventId, { ...failure, generation: failure.generation + 1 })).rejects.toThrow();
    await store.saveResultAfterStartFailure(accepted.eventId, failure);
    await store.markSettled(accepted.eventId, failure);

    const reopened = new FileEventStore(directory);
    await reopened.saveResultAfterStartFailure(accepted.eventId, failure);
    await expect(reopened.saveResultAfterStartFailure(accepted.eventId, {
      ...failure, outcome: { kind: 'failed', message: 'Different failure' },
    })).rejects.toThrow();
    expect(await reopened.readTurns(accepted.conversationId)).toEqual([
      expect.objectContaining({ operationId: accepted.operationId, pending: false, outcome: failure.outcome }),
    ]);
  });

  it('persists a legacy interrupted message above one MiB through event and conversation stores', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const text = 'legacy'.repeat(256 * 1024);
    const legacyEvent: AcceptedEvent = { ...event('legacy-long', 1), conversationId: id, operationId: turn.operationId,
      event: { kind: 'human_command', command: { kind: 'message', text }, speaker: { namespace: 'test', id: 'human' } } };
    const interrupted: TurnResult = { ...result(legacyEvent), outcome: { kind: 'interrupted', change: {
      operationId: 'legacy-cleanup', expectedVersion: 0, interruptedMessage: text,
    } } };
    await store.accept(legacyEvent);
    await store.markStarted(legacyEvent.eventId, turn);
    await store.saveResult(legacyEvent.eventId, interrupted);
    await new FileEventStore(directory).saveResult(legacyEvent.eventId, interrupted);
    await store.markSettled(legacyEvent.eventId, interrupted);

    const conversations = new ConversationStateStore(directory);
    await conversations.create(record());
    await conversations.apply(interrupted);
    expect((await conversations.read(id))?.state.interruptedMessage).toBe(text);
    const restored = await new FileEventStore(directory).restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(pending).toEqual([]);
  });

  it('persists and retries a large interrupted message without duplicating it in the receipt', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const text = 'x'.repeat(7 * 1024 * 1024);
    const input = { ...event('large-interruption', 1), conversationId: id, operationId: turn.operationId };
    const change = { operationId: 'large-interruption-save', expectedVersion: 0, interruptedMessage: text };
    const interrupted: TurnResult = { ...turn, event: input, outcome: { kind: 'interrupted', change } };

    await store.apply(interrupted);

    const path = join(directory, 'conversations', `${id}.json`);
    const saved = JSON.parse(await readFile(path, 'utf8')) as { daemonState: { receipts: unknown[] } };
    expect(Buffer.byteLength(JSON.stringify(saved.daemonState.receipts))).toBeLessThan(1024 * 1024);
    expect((await new ConversationStateStore(directory).read(id))?.state.interruptedMessage).toBe(text);
    await expect(new ConversationStateStore(directory).apply(interrupted)).resolves.toBeUndefined();

    const changed: TurnResult = { ...interrupted, outcome: { kind: 'interrupted', change: { ...change, interruptedMessage: `${text}different` } } };
    await expect(new ConversationStateStore(directory).apply(changed)).rejects.toThrow('Conversation result could not be applied');
  });

  it('normalizes an existing goal question consistently across result retries and settlement', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const accepted = event('goal-result', 1);
    await store.accept(accepted);
    const outcome: TurnResult = { ...result(accepted), outcome: { kind: 'completed', result: { kind: 'goal_registered',
      goal: { ...goalRecord(), questions: [{ id: '650e8400-e29b-41d4-a716-446655440001', recipient: 'human', body: 'Question', status: 'pending' }] } } } };
    await store.markStarted(accepted.eventId, { conversationId: outcome.conversationId, operationId: outcome.operationId, generation: outcome.generation });
    await store.saveResult(accepted.eventId, outcome);
    await new FileEventStore(directory).saveResult(accepted.eventId, outcome);
    await store.markSettled(accepted.eventId, outcome);
    const restored = await new FileEventStore(directory).restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(pending).toEqual([]);
  });

  it.each(['rename', 'after-rename'] as const)('discards a failed acceptance across restart (%s)', async (phase) => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const input = event('rejected', 1);
    if (phase === 'rename') injection.renameFailure = true;
    else injection.afterRenameFailure = true;
    await expect(store.accept(input)).rejects.toThrow();
    const restored = await new FileEventStore(directory).restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(pending).toEqual([]);
    expect(await store.accept(event('resent', 2))).toEqual({ kind: 'stored' });
    expect(await store.accept(input)).toEqual({ kind: 'stored' });
  });

  it.each(['ordinary', 'web', 'delegated'] as const)('keeps a synchronized %s acceptance when temporary cleanup fails', async (kind) => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const operationId = randomUUID();
    const input: AcceptedEvent = kind === 'web'
      ? { ...event(webOperationEventId(operationId), 1), requestId: webOperationRequestId({ id: operationId, fingerprint: 'a'.repeat(64) }) }
      : kind === 'delegated'
        ? { ...event('delegated', 1), conversationId: conversationId({ kind: 'daemon' }), source: 'daemon', lane: 'other',
          event: { kind: 'manager_result', managerId: id, operationId, outcome: 'completed' } }
        : event('ordinary', 1);
    const path = join(directory, 'daemon-events', `${createHash('sha256').update(input.eventId).digest('hex')}.json`);
    const { fail, publish } = failTemporaryCleanupOf(path);
    const log = vi.fn(async (_message: string) => {});
    const restoreLog = installDaemonErrorLog(log);
    try {
      const acceptance = await store.accept(input).then((value) => ({ value }), (error: unknown) => ({ error }));
      expect(fail.mock.calls).toEqual([[true]]);
      expect(acceptance).toEqual({ value: { kind: 'stored' } });
      expect(log.mock.calls.flat()).toEqual(['temporary cleanup failed']);
    } finally { restoreLog(); }
    const reader = new FileEventStore(directory);
    const pending = [];
    for await (const record of (await reader.restore()).pending) pending.push(record);
    expect(pending).toEqual([{ state: 'queued', event: input }]);
    await expect(reader.accept(input)).resolves.toEqual({ kind: 'duplicate', state: 'queued', event: input });
    expect(publish).toHaveBeenCalledOnce();
    if (kind === 'web') {
      await expect(reader.readQueuedWebOperation(operationId)).resolves.toEqual(input);
      await expect(reader.readWebAcceptance(operationId)).resolves.toBeUndefined();
      await reader.markStarted(input.eventId, result(input));
      await expect(reader.readWebAcceptance(operationId)).resolves.toEqual(input);
    }
  });

  it.skipIf(process.platform === 'win32').each(['ordinary', 'web'] as const)('discards a %s acceptance when directory sync and cleanup both fail', async (kind) => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const operationId = randomUUID();
    const input = kind === 'web'
      ? { ...event(webOperationEventId(operationId), 1), requestId: webOperationRequestId({ id: operationId, fingerprint: 'a'.repeat(64) }) }
      : event('ordinary', 1);
    const path = join(directory, 'daemon-events', `${createHash('sha256').update(input.eventId).digest('hex')}.json`);
    const { fail, publish } = failTemporaryCleanupOf(path);
    injection.eventDirectorySyncFailure = true;
    await expect(store.accept(input)).rejects.toMatchObject({
      errors: [expect.objectContaining({ message: 'event directory sync failed' }),
        expect.objectContaining({ message: 'temporary cleanup failed' })],
    });
    expect(fail.mock.calls).toEqual([[false]]);
    expect(publish).toHaveBeenCalledOnce();
    const reader = new FileEventStore(directory);
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    if (kind === 'web') {
      await expect(reader.readQueuedWebOperation(operationId)).resolves.toBeUndefined();
      await expect(reader.readWebAcceptance(operationId)).resolves.toBeUndefined();
    }
    const { pending } = await reader.restore();
    await expect(pending[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true });
  });

  it.each([1, 2])('recovers a committed Web receipt and starts its turn after %s transient lock release failures', async (failedReleases) => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const id = randomUUID();
    const accepted = { ...event(webOperationEventId(id), 1),
      requestId: webOperationRequestId({ id, fingerprint: 'a'.repeat(64) }) };
    const syncing = deferred<void>();
    const commit = deferred<void>();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    injection.beforeSync = async () => { syncing.resolve(); await commit.promise; };
    injection.lockReleaseFailures = failedReleases;
    const accepting = store.accept(accepted);
    try {
      await Promise.race([syncing.promise, accepting.then(() => { throw new Error('Acceptance completed before file sync'); })]);
      vi.advanceTimersByTime(5_001);
      commit.resolve();
      await expect(accepting).resolves.toEqual({ kind: 'stored' });
    } finally {
      commit.resolve();
      await accepting.catch(() => {});
      injection.beforeSync = undefined;
      vi.useRealTimers();
    }
    const lockPath = join(directory, 'daemon-events', '.lock');
    if (failedReleases === 1) await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    else await expect(stat(lockPath)).resolves.toBeDefined();
    const oppositeId = randomUUID();
    // A cold reader must not inspect other records when checking an unconfirmed receipt.
    const unrelated = join(directory, 'daemon-events', 'unrelated.json');
    await writeFile(unrelated, 'not json');
    const reader = new FileEventStore(directory);
    await expect(reader.readWebAcceptance(id)).resolves.toBeUndefined();
    await expect(stat(lockPath)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(reader.readWebAcceptance(oppositeId)).resolves.toBeUndefined();
    await rm(unrelated);
    await expect(reader.accept({ ...accepted, operationId: randomUUID(), acceptedSequence: 2 })).resolves.toEqual({
      kind: 'duplicate', event: accepted, state: 'queued',
    });
    const identity = { conversationId: accepted.conversationId, operationId: accepted.operationId, generation: 1 };
    await reader.markStarted(accepted.eventId, identity);
    await writeFile(unrelated, 'not json');
    await expect(reader.readWebAcceptance(id)).resolves.toEqual(accepted);
    await rm(unrelated);
    const pending = [];
    for await (const value of (await new FileEventStore(directory).restore()).pending) pending.push(value);
    expect(pending).toEqual([{ state: 'running', event: accepted, turn: identity }]);
  });

  it('does not publish a Web receipt whose renamed record fails to commit', async () => {
    const directory = await root();
    const id = randomUUID();
    const accepted = { ...event(webOperationEventId(id), 1),
      requestId: webOperationRequestId({ id, fingerprint: 'a'.repeat(64) }) };
    const store = new FileEventStore(directory);
    const reader = new FileEventStore(directory);
    const observed = deferred<Awaited<ReturnType<FileEventStore['readWebAcceptance']>>>();
    injection.afterRename = () => { void reader.readWebAcceptance(id).then(observed.resolve, observed.reject); };
    injection.afterRenameFailure = true;
    await expect(store.accept(accepted)).rejects.toThrow('commit acknowledgement failed');
    await expect(observed.promise).resolves.toBeUndefined();
    injection.afterRename = undefined;
    await expect(store.accept(accepted)).resolves.toEqual({ kind: 'stored' });
    await expect(reader.readWebAcceptance(id)).resolves.toBeUndefined();
    await store.markStarted(accepted.eventId, result(accepted));
    await expect(reader.readWebAcceptance(id)).resolves.toEqual(accepted);
  });

  it('keeps an orphaned queued Web record unconfirmed until a durable retry starts it', async () => {
    const directory = await root();
    const id = randomUUID();
    const accepted = { ...event(webOperationEventId(id), 1),
      requestId: webOperationRequestId({ id, fingerprint: 'a'.repeat(64) }) };
    const retry = { ...accepted, operationId: randomUUID(), acceptedSequence: 2 };
    const eventPath = join(directory, 'daemon-events', `${createHash('sha256').update(accepted.eventId).digest('hex')}.json`);
    const store = new FileEventStore(directory);
    const reader = new FileEventStore(directory);
    if (process.platform === 'win32') injection.afterRenameFailure = true;
    else injection.eventDirectorySyncFailure = true;
    injection.eventUnlinkFailure = eventPath;

    await expect(store.accept(accepted)).rejects.toThrow('event rollback failed');
    expect(JSON.parse(await readFile(eventPath, 'utf8'))).toMatchObject({ state: 'queued', event: accepted });
    await expect(reader.readWebAcceptance(id)).resolves.toBeUndefined();
    await expect(reader.accept({ ...retry, requestId: webOperationRequestId({ id, fingerprint: 'b'.repeat(64) }) }))
      .rejects.toThrow('Conflicting Director Web operation');
    if (process.platform !== 'win32') {
      injection.eventDirectorySyncFailure = true;
      await expect(reader.accept(retry)).rejects.toThrow('event directory sync failed');
      await expect(reader.readWebAcceptance(id)).resolves.toBeUndefined();
      injection.eventDirectorySyncFailure = true;
      const { pending } = await new FileEventStore(directory).restore();
      await expect(pending[Symbol.asyncIterator]().next()).rejects.toThrow('event directory sync failed');
    }
    const restoredQueue = [];
    for await (const value of (await new FileEventStore(directory).restore()).pending) restoredQueue.push(value);
    expect(restoredQueue).toEqual([{ state: 'queued', event: accepted }]);
    await expect(reader.accept(retry)).resolves.toEqual({ kind: 'duplicate', event: accepted, state: 'queued' });
    await expect(reader.readWebAcceptance(id)).resolves.toBeUndefined();
    await reader.markStarted(accepted.eventId, result(accepted));
    await expect(new FileEventStore(directory).readWebAcceptance(id)).resolves.toEqual(accepted);
    expect((await readdir(join(directory, 'daemon-events'))).filter((name) => name.endsWith('.json'))).toHaveLength(1);
  });

  it('restores a deferred result as pending and processes the same event after resumption', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const input = event('deferred', 1);
    const deferredResult: TurnResult = { ...result(input), outcome: { kind: 'deferred' } };
    await store.accept(input);
    await store.markStarted(input.eventId, deferredResult);
    await store.saveResult(input.eventId, deferredResult);
    const restarted = new FileEventStore(directory);
    const pending = [];
    for await (const value of (await restarted.restore()).pending) pending.push(value);
    expect(pending).toEqual([{ state: 'settling', event: input, result: deferredResult }]);
    await restarted.markSettled(input.eventId, deferredResult);
    await restarted.markSettled(input.eventId, deferredResult);
    const queued = [];
    for await (const value of (await restarted.restore()).pending) queued.push(value);
    expect(queued).toEqual([{ state: 'queued', event: input }]);
    const resumed: TurnResult = { ...deferredResult, generation: 2, outcome: { kind: 'completed', result: { kind: 'reply', message: 'handled' } } };
    await restarted.markStarted(input.eventId, resumed);
    await restarted.saveResult(input.eventId, resumed);
    await restarted.markSettled(input.eventId, resumed);
    const settled = [];
    for await (const value of (await restarted.restore()).pending) settled.push(value);
    expect(settled).toEqual([]);
  });

  it('retains queued data when permission blocks a start write and allows retry after access returns', async () => {
    const directory = await root();
    const store = new FileEventStore(directory);
    const input = event('a', 1);
    await store.accept(input);
    injection.beforeSync = async () => { throw Object.assign(new Error('Start write denied'), { code: 'EACCES' }); };
    try { await expect(store.markStarted('a', result(input))).rejects.toThrow('Start write denied'); }
    finally { injection.beforeSync = undefined; }
    const restored = await new FileEventStore(directory).restore();
    const pending = [];
    for await (const value of restored.pending) pending.push(value);
    expect(pending).toEqual([{ state: 'queued', event: input }]);
    await store.markStarted('a', result(input));
    expect(await new FileEventStore(directory).readTurns(input.conversationId))
      .toMatchObject([{ operationId: input.operationId, pending: false }]);
    expect((await readdir(join(directory, 'daemon-events'))).some((name) => name.endsWith('.tmp'))).toBe(false);
  });
});

describe('conditional conversation state persistence', () => {
  it('retains completed and unconfirmed proposal deliveries across store recreation', async () => {
    const directory = await root();
    const store = new ProposalDeliveries(directory);
    expect((await store.begin('event-A/channel/0', 'A1', 'C0DIR')).state).toBe('started');
    expect((await new ProposalDeliveries(directory).begin('event-A/channel/0', 'A1', 'C0DIR')).state).toBe('uncertain');
    await store.complete('event-A/channel/0', 'posted-A');
    expect((await new ProposalDeliveries(directory).begin('event-A/channel/0', 'A1', 'C0DIR')).state).toBe('completed');
    expect((await store.begin('event-B/channel/0', 'B1', 'C0DIR')).state).toBe('started');
    expect((await store.begin('event-A/channel/0', 'changed', 'C1')).state).toBe('completed');
    await expect(store.complete('missing', 'timestamp')).rejects.toThrow();
  });

  it('restores the same proposal event after state persistence succeeds but notification persistence fails', async () => {
    const directory = await root();
    const directorId = conversationId({ kind: 'daemon' });
    const managerId = conversationId(assignment);
    const store = new ConversationStateStore(directory);
    await store.create({ ...record(), id: directorId, agent: 'director', assignment: { kind: 'daemon' } });
    const proposal = { proposalId: randomUUID(), revision: 1, managerId, repositoryDirectory: '/repo',
      summary: { objective: 'Saved proposal', outOfScope: [], acceptanceCriteria: ['Only one event'], constraints: [] } };
    const accepted = { ...event('proposal-event', 1), conversationId: directorId };
    const saved: TurnResult = { ...result(accepted), outcome: { kind: 'completed', result: { kind: 'reply', message: 'Prepared' },
      change: { operationId: 'save-proposal', expectedVersion: 0, proposal: { revision: 1, proposals: [proposal] } },
      proposalEvent: { proposals: [proposal], message: 'Saved proposal event' } } };
    const notifications = new DaemonNotifications(directory);
    const failure = vi.spyOn(notifications, 'save').mockRejectedValueOnce(new Error('notification persistence failed'));
    const conversations = new DaemonConversations(store, new DaemonRouting(directory), notifications, vi.fn(async () => {}), vi.fn(), new FileEventStore(directory));
    await expect(conversations.apply(saved)).rejects.toThrow('notification persistence failed');
    expect((await store.read(directorId))?.state.proposals).toEqual([proposal]);
    failure.mockRestore();
    const delivery = vi.fn(async (_id: string, _output: PortOutput) => {});
    const reopened = new DaemonConversations(new ConversationStateStore(directory), new DaemonRouting(directory),
      new DaemonNotifications(directory), delivery, vi.fn(), new FileEventStore(directory));
    await reopened.apply(saved);
    await reopened.apply(saved);
    const notices = [];
    for await (const notice of new DaemonNotifications(directory).iterate()) notices.push(notice);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ id: `proposal-${saved.operationId}`, proposalEvent: { proposals: [proposal] } });
    expect(delivery.mock.calls.filter(([, output]) => output.kind === 'notice')).toHaveLength(1);
  });

  it('keeps a settling proposal notice available to Slack without duplicating the Director transcript', async () => {
    const directory = await root();
    const director = { kind: 'daemon' } as const;
    const directorId = conversationId(director);
    const store = new ConversationStateStore(directory);
    await store.create({ ...record(), id: directorId, agent: 'director', assignment: director });
    const accepted = { ...event('empty-proposals', 1), conversationId: directorId };
    const message = 'No pending proposals';
    const saved: TurnResult = { ...result(accepted), outcome: { kind: 'completed',
      result: { kind: 'reply', message }, proposalEvent: { proposals: [], message } } };
    const events = new FileEventStore(directory);
    await events.accept(accepted);
    await events.markStarted(accepted.eventId, saved);
    await events.saveResult(accepted.eventId, saved);
    const notifications = new DaemonNotifications(directory);
    const delivery = vi.fn(async (_id: string, _output: PortOutput) => {});
    const conversations = new DaemonConversations(store, new DaemonRouting(directory), notifications, delivery, vi.fn(), events);
    await conversations.apply(saved);
    const proposalNoticeId = `proposal-${saved.operationId}`;
    const savedNotices = [];
    for await (const notice of notifications.iterate()) savedNotices.push(notice);
    expect(savedNotices).toContainEqual(expect.objectContaining({ id: proposalNoticeId, message }));
    const display = async () => {
      const items: SnapshotItem[] = [];
      for await (const item of (await conversations.snapshot(directorId, { toolHistory: true })).items) items.push(item);
      return items;
    };
    const uncommitted = await display();
    expect(uncommitted).not.toContainEqual(expect.objectContaining({ kind: 'display_event', event: expect.objectContaining({ id: proposalNoticeId }) }));
    expect(uncommitted).not.toContainEqual(expect.objectContaining({ kind: 'turn_result', operationId: saved.operationId }));
    expect(delivery.mock.calls.map(([, output]) => output).filter(({ kind }) => kind === 'result' || kind === 'notice'))
      .toEqual([expect.objectContaining({ kind: 'result', result: { kind: 'reply', message } })]);
    await events.markSettled(accepted.eventId, saved);
    const committed = await display();
    expect(committed).not.toContainEqual(expect.objectContaining({ kind: 'display_event', event: expect.objectContaining({ id: proposalNoticeId }) }));
    expect(committed.filter(({ kind }) => kind === 'turn_result')).toEqual([
      expect.objectContaining({ operationId: saved.operationId, result: { kind: 'reply', message } }),
    ]);
  });

  it.each([false, true])('restores an old settling turn without resurrecting its pending proposal (applied=%s)', async (applied) => {
    const directory = await root();
    const pending = { revision: 4, repositoryDirectory: '/repo', summary: {
      objective: '旧ターンの登録案', outOfScope: [], acceptanceCriteria: ['復元で案を作らない'], constraints: [],
    } };
    const accepted = { ...event('old-make-goal', 1), conversationId: id, operationId: turn.operationId };
    const change = { operationId: 'old-turn-result', expectedVersion: 0, proposal: { revision: 4, pending },
      session: { provider: 'mock', model: null, sessionId: 'after' } };
    const legacy = { schemaVersion: 1, id, agent: 'manager', assignment,
      counterpart: { namespace: 'test', id: 'human' }, lastSpeaker: null, provider: 'mock', model: null,
      sessionId: applied ? 'after' : 'before', bindings: [], revision: applied ? 4 : 0,
      pending: applied ? pending : null, approval: null, running: null,
      daemonState: { version: applied ? 1 : 0, receipts: applied ? [{ turn, change, version: 1 }] : [] } };
    await writePrivateFile(join(directory, 'conversations', `${id}.json`), JSON.stringify(legacy));
    const result = { ...turn, event: accepted, outcome: { kind: 'completed', result: { kind: 'reply', message: '旧ターンの返事' },
      change } };
    const key = createHash('sha256').update(accepted.eventId).digest('hex');
    await writePrivateFile(join(directory, 'daemon-events', `${key}.json`), JSON.stringify({ state: 'settling', event: accepted, result }));
    const restored = await new FileEventStore(directory).restore();
    for await (const saved of restored.pending) {
      if (saved.state === 'settling') {
        await new ConversationStateStore(directory).apply(saved.result);
        await new ConversationStateStore(directory).apply(saved.result);
      }
    }
    expect(await new ConversationStateStore(directory).read(id)).toMatchObject({
      record: { sessionId: 'after' }, state: { version: 1, proposals: [], session: { sessionId: 'after' } },
    });
    expect(await new ConversationStateStore(directory).save(turn, { operationId: change.operationId, expectedVersion: change.expectedVersion,
      session: { ...change.session, sessionId: 'different' } }, signal())).toMatchObject({ kind: 'error', code: 'forbidden' });
  });

  it('persists legacy registration recovery outside the pending list and replays its clearing receipt', async () => {
    const directory = await root();
    const pending = { revision: 4, repositoryDirectory: '/repo', summary: {
      objective: 'Approved reservation', outOfScope: [], acceptanceCriteria: ['Restored'], constraints: [],
    } };
    const goalId = '11111111-1111-4111-8111-111111111111';
    const legacy = { schemaVersion: 1, id, agent: 'manager', assignment, counterpart: { namespace: 'local', id: 'operator' },
      lastSpeaker: null, provider: 'mock', model: null, sessionId: null, bindings: [], revision: 4, pending,
      approval: { state: 'reserved', revision: 4, repositoryDirectory: '/repo', goalId }, running: null };
    await writePrivateFile(join(directory, 'conversations', `${id}.json`), JSON.stringify(legacy));
    const store = new ConversationStateStore(directory);
    const saved = await store.read(id);
    expect(saved!.state.registrationRecovery).toEqual({ ...pending, goalId });
    expect(saved!.record.proposals).toEqual([]);
    const change = { operationId: 'persist-recovery', expectedVersion: 0, registrationRecovery: saved!.state.registrationRecovery,
      interruptedMessage: 'Independent receipt data' };
    expect(await store.save(turn, change, signal())).toMatchObject({ kind: 'state_saved', version: 1 });
    const restarted = new ConversationStateStore(directory);
    expect((await restarted.read(id))!.state.registrationRecovery).toEqual({ ...pending, goalId });
    expect(await restarted.save(turn, change, signal())).toMatchObject({ kind: 'state_saved', version: 1, duplicate: true });
    const clear = { operationId: 'clear-recovery', expectedVersion: 1, registrationRecovery: null };
    expect(await restarted.save(turn, clear, signal())).toMatchObject({ kind: 'state_saved', version: 2 });
    expect(await new ConversationStateStore(directory).save(turn, clear, signal())).toMatchObject({ kind: 'state_saved', version: 2, duplicate: true });
    expect((await restarted.read(id))!.record).toMatchObject({ schemaVersion: 2, proposals: [], approvals: [] });
    expect((await restarted.read(id))!.state.registrationRecovery).toBeUndefined();
  });

  it('restores a current settling proposal together with its session update', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create({ ...record(), sessionId: 'before' });
    const proposal = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, repositoryDirectory: '/repo',
      summary: { objective: 'Current proposal', outOfScope: [], acceptanceCriteria: ['Preserve the proposal'], constraints: [] } };
    const accepted = { ...event('current-make-goal', 1), conversationId: id, operationId: turn.operationId };
    const saved = { ...turn, event: accepted, outcome: { kind: 'completed', result: { kind: 'reply', message: 'Current proposal' },
      change: { operationId: 'current-turn-result', expectedVersion: 0, proposal: { revision: 1, proposals: [proposal] },
        session: { provider: 'mock', model: null, sessionId: 'after' } } } };
    const key = createHash('sha256').update(accepted.eventId).digest('hex');
    await writePrivateFile(join(directory, 'daemon-events', `${key}.json`), JSON.stringify({ state: 'settling', event: accepted, result: saved }));
    const restored = await new FileEventStore(directory).restore();
    for await (const value of restored.pending) {
      if (value.state === 'settling') await new ConversationStateStore(directory).apply(value.result);
    }
    expect(await new ConversationStateStore(directory).read(id)).toMatchObject({
      record: { sessionId: 'after' }, state: { proposals: [proposal], session: { sessionId: 'after' } },
    });
  });

  it('does not execute a queued old approval by assigning it to a new proposal', async () => {
    const directory = await root();
    const legacy = { schemaVersion: 1, id, agent: 'manager', assignment,
      counterpart: { namespace: 'test', id: 'human' }, lastSpeaker: null, provider: 'mock', model: null,
      sessionId: null, bindings: [], revision: 4, pending: { revision: 4, repositoryDirectory: '/repo',
        summary: { objective: '旧形式の案', outOfScope: [], acceptanceCriteria: ['新案へ承認を流用しない'], constraints: [] } },
      approval: null, running: null };
    await writePrivateFile(join(directory, 'conversations', `${id}.json`), JSON.stringify(legacy));
    const accepted = { ...event('old-approval', 1), conversationId: id, event: {
      kind: 'human_command', speaker: { namespace: 'test', id: 'human' },
      command: { kind: 'approve_summary', conversationId: id, revision: 4 },
    } };
    const key = createHash('sha256').update(accepted.eventId).digest('hex');
    await writePrivateFile(join(directory, 'daemon-events', `${key}.json`), JSON.stringify({ state: 'queued', event: accepted }));
    const restored = await new FileEventStore(directory).restore();
    const pending = [];
    for await (const saved of restored.pending) pending.push(saved);
    expect(pending).toEqual([]);
  });

  it.each((['manager', 'director'] as const).flatMap((agent) => [false, true].map((withReceipt) => ({ agent, withReceipt }))))('opens an old pending proposal without inheriting it and keeps saving the conversation ($agent, receipt=$withReceipt)', async ({ agent, withReceipt }) => {
    const directory = await root();
    const assignment = agent === 'director' ? { kind: 'daemon' as const }
      : { kind: 'repository' as const, repositoryDirectory: '/repo' };
    const id = conversationId(assignment);
    const turn = { conversationId: id, operationId: 'turn-1', generation: 1 };
    const pending = { revision: 4, repositoryDirectory: '/repo', summary: {
      objective: '旧形式の登録案', outOfScope: [], acceptanceCriteria: ['旧案を移行しない'], constraints: [],
    }, ...(agent === 'director' ? { managerId: conversationId({ kind: 'repository', repositoryDirectory: '/repo' }) } : {}) };
    const legacy = { schemaVersion: 1, id, agent, assignment,
      counterpart: { namespace: 'test', id: 'human' }, lastSpeaker: null, provider: 'mock', model: null,
      sessionId: 'existing-session', bindings: [], revision: 4, pending, approval: null, running: null,
      ...(withReceipt ? { daemonState: { version: 1, receipts: [{ turn,
        change: { operationId: 'old-proposal-save', expectedVersion: 0, proposal: { revision: 4, pending } }, version: 1,
      }] } } : {}),
    };
    await writePrivateFile(join(directory, 'conversations', `${id}.json`), JSON.stringify(legacy));
    const store = new ConversationStateStore(directory);
    const opened = await store.read(id);
    expect(opened).toMatchObject({ record: { id, agent, assignment, sessionId: 'existing-session' }, state: { proposals: [] } });
    const change = { operationId: 'new-session-save', expectedVersion: opened!.state.version,
      session: { provider: 'mock', model: null, sessionId: 'new-session' } };
    expect(await store.save(turn, change, signal())).toMatchObject({ kind: 'state_saved' });
    const reopened = await new ConversationStateStore(directory).read(id);
    expect(reopened).toMatchObject({ state: { proposals: [], session: { sessionId: 'new-session' } } });
    const serialized: unknown = JSON.parse(await readFile(join(directory, 'conversations', `${id}.json`), 'utf8'));
    expect(serialized).toHaveProperty('proposals', []);
    expect(serialized).not.toHaveProperty('pending');
  });

  it.each(['manager', 'director'] as const)('settles an already applied old session result without restoring its proposal for %s', async (agent) => {
    const directory = await root();
    const assignment = agent === 'director' ? { kind: 'daemon' as const }
      : { kind: 'repository' as const, repositoryDirectory: '/repo' };
    const id = conversationId(assignment);
    const accepted = { ...event('session-settlement', 1, agent === 'manager' ? '/verify' : 'Continue the conversation'), conversationId: id };
    const turn = { conversationId: id, operationId: accepted.operationId, generation: 1 };
    const pending = { revision: 4, repositoryDirectory: '/repo', summary: {
      objective: '旧案', outOfScope: [], acceptanceCriteria: ['移行しない'], constraints: [],
    }, ...(agent === 'director' ? { managerId: conversationId({ kind: 'repository', repositoryDirectory: '/repo' }) } : {}) };
    const change = { operationId: 'saved-session-change', expectedVersion: 1,
      session: { provider: 'mock', model: null, sessionId: 'already-saved' } };
    const saved: TurnResult = { ...turn, event: accepted, outcome: {
      kind: 'completed', result: { kind: 'reply', message: 'Already completed' }, change,
    } };
    await writePrivateFile(join(directory, 'conversations', `${id}.json`), JSON.stringify({
      schemaVersion: 1, id, agent, assignment, counterpart: { namespace: 'test', id: 'human' },
      lastSpeaker: null, provider: 'mock', model: null, sessionId: 'already-saved', bindings: [],
      revision: 4, pending, approval: null, running: null,
      daemonState: { version: 2, receipts: [
        { turn: { ...turn, operationId: 'old-proposal-turn' }, change: { operationId: 'old-proposal-change', expectedVersion: 0, proposal: { revision: 4, pending } }, version: 1 },
        { turn, change, version: 2 },
      ] },
    }));
    await writePrivateFile(join(directory, 'daemon-events', `${createHash('sha256').update(accepted.eventId).digest('hex')}.json`),
      JSON.stringify({ state: 'settling', event: accepted, result: saved }));
    const events = new FileEventStore(directory);
    const restored = await events.restore();
    const entries = [];
    for await (const entry of restored.pending) entries.push(entry);
    expect(entries).toEqual([{ state: 'settling', event: accepted, result: saved }]);
    const store = new ConversationStateStore(directory);
    await store.apply(saved);
    await events.markSettled(accepted.eventId, saved);
    expect((await new ConversationStateStore(directory).read(id))?.state).toMatchObject({
      version: 2, proposals: [], approvals: [], session: { sessionId: 'already-saved' },
    });
    const settled = await new FileEventStore(directory).restore();
    const remaining = [];
    for await (const entry of settled.pending) remaining.push(entry);
    expect(remaining).toEqual([]);
  });

  it('reads the existing conversation format and saves a versioned session atomically', async () => {
    const directory = await root();
    await ensurePrivateDirectory(join(directory, 'conversations'));
    await writeFile(join(directory, 'conversations', `${id}.json`), JSON.stringify(record()));
    const store = new ConversationStateStore(directory);
    expect((await store.read(id))?.state.version).toBe(0);
    const change = { operationId: 'save-session', expectedVersion: 0, session: { provider: 'codex', model: 'new', sessionId: 'session' } };
    expect(await store.save(turn, change, signal())).toEqual({ kind: 'state_saved', version: 1, duplicate: false });
    const restarted = new ConversationStateStore(directory);
    expect((await restarted.read(id))?.state.session).toEqual(change.session);
    expect(await restarted.save(turn, change, signal())).toEqual({ kind: 'state_saved', version: 1, duplicate: true });
    expect(await restarted.save(turn, { ...change, session: { ...change.session, model: 'other' } }, signal())).toMatchObject({ kind: 'error', code: 'forbidden' });
    expect(await restarted.save(turn, { ...change, operationId: 'other' }, signal())).toMatchObject({ kind: 'error', code: 'version_conflict' });
  });

  it('returns a committed duplicate receipt when cancellation arrives during its lookup', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const change = { operationId: 'cancelled-duplicate-lookup', expectedVersion: 0,
      session: { provider: 'codex', model: null, sessionId: 'saved' } };
    await store.save(turn, change, signal());

    const entered = deferred<void>();
    const release = deferred<void>();
    const internalStore = store as unknown as { load: (conversationId: string) => Promise<unknown> };
    const load = internalStore.load.bind(store);
    const loadSpy = vi.spyOn(internalStore, 'load').mockImplementation(async (conversationId) => {
      entered.resolve();
      await release.promise;
      return load(conversationId);
    });
    const abort = new AbortController();
    const retry = store.save(turn, change, abort.signal);
    try {
      await entered.promise;
      abort.abort();
      release.resolve();
      await expect(retry).resolves.toEqual({ kind: 'state_saved', version: 1, duplicate: true });
    } finally {
      release.resolve();
      loadSpy.mockRestore();
    }
  });

  it('reconciles a committed conversation save and rejects operation reuse by another turn', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const change = { operationId: 'uncertain-save', expectedVersion: 0, session: { provider: 'codex', model: null, sessionId: 'saved' } };
    injection.afterRenameFailure = true;
    await expect(store.save(turn, change, signal())).rejects.toThrow();
    expect(await new ConversationStateStore(directory).save(turn, change, signal())).toEqual({ kind: 'state_saved', version: 1, duplicate: true });
    expect(await store.save({ ...turn, generation: 2 }, change, signal())).toMatchObject({ kind: 'error', code: 'forbidden' });
    expect((await store.read(id))?.state.version).toBe(1);
  });

  it('applies a turn result once after its conversation write loses the rename acknowledgement', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const input = { ...event('apply-result', 1), conversationId: id };
    const change = { operationId: 'apply-result-change', expectedVersion: 0,
      session: { provider: 'codex', model: null, sessionId: 'result-session' } };
    const saved = { ...result(input), outcome: { kind: 'completed', result: { kind: 'reply', message: 'Done' }, change } } satisfies TurnResult;
    const published = vi.fn();
    injection.afterRename = published;
    injection.afterRenameFailure = true;

    await store.apply(saved);
    const reader = new ConversationStateStore(directory);
    expect((await reader.read(id))?.state).toMatchObject({ version: 1, session: change.session });
    await reader.apply(saved);
    expect((await reader.read(id))?.state.version).toBe(1);
    expect(published).toHaveBeenCalledOnce();
  });

  it('bounds receipt history while preserving recent retries and rejecting old versions', async () => {
    const directory = await root(); const store = new ConversationStateStore(directory);
    await store.create(record());
    for (let index = 0; index < 40; index++) {
      expect(await store.save(turn, { operationId: `save-${index}`, expectedVersion: index,
        session: { provider: 'codex', model: null, sessionId: 'x'.repeat(100_000) } }, signal())).toMatchObject({ kind: 'state_saved', version: index + 1 });
    }
    const saved = JSON.parse(await readFile(join(directory, 'conversations', `${id}.json`), 'utf8')) as { daemonState: { receipts: unknown[] } };
    expect(saved.daemonState.receipts.length).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(JSON.stringify(saved.daemonState.receipts))).toBeLessThanOrEqual(1024 * 1024);
    const restarted = new ConversationStateStore(directory);
    expect((await restarted.read(id))?.state.version).toBe(40);
    expect(await restarted.save(turn, { operationId: 'save-39', expectedVersion: 39,
      session: { provider: 'codex', model: null, sessionId: 'x'.repeat(100_000) } }, signal())).toMatchObject({ kind: 'state_saved', duplicate: true });
    expect(await restarted.save(turn, { operationId: 'save-0', expectedVersion: 0,
      session: { provider: 'codex', model: null, sessionId: 'old' } }, signal())).toMatchObject({ kind: 'error', code: 'version_conflict' });
  });

  it('allows only one of two competing expected-version writes', async () => {
    const directory = await root();
    await new ConversationStateStore(directory).create(record());
    const replies = await Promise.all(['a', 'b'].map((operationId) => new ConversationStateStore(directory).save(turn,
      { operationId, expectedVersion: 0, session: { provider: 'codex', model: null, sessionId: operationId } }, signal())));
    expect(replies.filter((reply) => reply.kind === 'state_saved')).toHaveLength(1);
    expect(replies.filter((reply) => reply.kind === 'error' && reply.code === 'version_conflict')).toHaveLength(1);
    expect((await new ConversationStateStore(directory).read(id))?.state.version).toBe(1);
  });

  it('rejects a reservation for another repository and leaves the conversation unchanged', async () => {
    const store = new ConversationStateStore(await root());
    await store.create(record());
    const reply = await store.save(turn, { operationId: 'invalid', expectedVersion: 0,
      approvals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, goalId, repositoryDirectory: '/other', state: 'reserved' }] }, signal());
    expect(reply).toMatchObject({ kind: 'error', code: 'forbidden' });
    expect((await store.read(id))?.state.version).toBe(0);
  });

  it('acknowledges a committed version when cancellation arrives after atomic publication', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const abort = new AbortController();
    injection.afterRename = () => abort.abort();
    expect(await store.save(turn, { operationId: 'committed-before-abort', expectedVersion: 0,
      session: { provider: 'codex', model: null, sessionId: 'kept' } }, abort.signal)).toEqual({ kind: 'state_saved', version: 1, duplicate: false });
    expect((await store.read(id))?.state.session.sessionId).toBe('kept');
    expect((await readdir(join(directory, 'conversations'))).sort()).toEqual([`${id}.json`]);
  });

  it('acknowledges the original conversation version when the deadline passes after publication', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const published = vi.fn();
    injection.afterRename = (path) => {
      if (path !== join(directory, 'conversations', `${id}.json`)) return;
      published();
      vi.advanceTimersByTime(30_001);
    };

    const change = { operationId: 'published-after-deadline', expectedVersion: 0,
      session: { provider: 'codex' as const, model: null, sessionId: 'kept' } };
    await expect(store.save(turn, change, signal())).resolves.toEqual({ kind: 'state_saved', version: 1, duplicate: false });
    expect(published).toHaveBeenCalledTimes(1);
    const restored = await new ConversationStateStore(directory).read(id);
    expect(restored?.state).toMatchObject({ version: 1, session: { sessionId: 'kept' } });
  }, 10_000);

  it('waits for cancellation cleanup before replying, without publishing a version', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const entered = deferred<void>();
    const release = deferred<void>();
    injection.beforeSync = async () => { entered.resolve(); await release.promise; };
    const abort = new AbortController();
    const save = store.save(turn, { operationId: 'cancelled', expectedVersion: 0, session: { provider: 'codex', model: null, sessionId: 'lost' } }, abort.signal);
    const rejected = expect(save).rejects.toThrow();
    await entered.promise;
    abort.abort();
    expect((await store.read(id))?.state.version).toBe(0);
    release.resolve();
    await rejected;
    expect((await readdir(join(directory, 'conversations'))).sort()).toEqual([`${id}.json`]);
  });

  it('applies a saved turn result once, including an interrupted change', async () => {
    const directory = await root();
    const store = new ConversationStateStore(directory);
    await store.create(record());
    const input = { ...event('a', 1), conversationId: id, operationId: turn.operationId };
    const completed: TurnResult = { ...turn, event: input, outcome: { kind: 'interrupted',
      change: { operationId: 'finish', expectedVersion: 0, session: { provider: 'codex', model: null, sessionId: 'saved' } } } };
    await store.apply(completed);
    await new ConversationStateStore(directory).apply(completed);
    expect((await store.read(id))?.state.version).toBe(1);
    expect((await store.read(id))?.state.session.sessionId).toBe('saved');
  });
});

describe('private asynchronous I/O and existing files', () => {
  it('holds a lock across a deferred Promise and rejects a cancelled waiter', async () => {
    const directory = await root();
    const path = join(directory, 'lock');
    const entered = deferred<void>();
    const release = deferred<void>();
    const lock = new FileAsyncLock();
    const first = lock.exclusive(path, async () => { entered.resolve(); await release.promise; return 42; }, io());
    await entered.promise;
    expect(await readFile(path, 'utf8')).toContain('token');
    const abort = new AbortController();
    const action = vi.fn(async () => 2);
    const second = lock.exclusive(path, action, { signal: abort.signal, timeoutMs: 5000 });
    const rejected = expect(second).rejects.toThrow();
    abort.abort();
    await rejected;
    expect(action).not.toHaveBeenCalled();
    expect(await lock.exclusive(join(directory, 'other'), async () => 3, io())).toBe(3);
    release.resolve();
    expect(await first).toBe(42);
    expect(await readPrivateFile(path, 4096)).toBeUndefined();
  });

  it('keeps a timed-out lock until the action and release have completed', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const path = join(directory, 'lock');
    const entered = deferred<void>();
    const release = deferred<void>();
    const operation = new FileAsyncLock().exclusive(path, async () => { entered.resolve(); await release.promise; }, { signal: signal(), timeoutMs: 10 });
    const rejected = expect(operation).rejects.toMatchObject({ name: 'TimeoutError' });
    await entered.promise;
    await vi.advanceTimersByTimeAsync(10);
    expect(await readPrivateFile(path, 4096)).toBeDefined();
    release.resolve();
    await rejected;
    expect(await readPrivateFile(path, 4096)).toBeUndefined();
  });

  it('releases failed actions, reports release failure, and recovers a dead legacy holder', async () => {
    const directory = await root();
    const path = join(directory, 'lock');
    const lock = new FileAsyncLock();
    await expect(lock.exclusive(path, async () => { throw new Error('failed'); }, io())).rejects.toThrow();
    await writeFile(path, JSON.stringify({ pid: 2147483647, processIdentity: { startTime: 'darwin-start-v2:1' } }));
    expect(await lock.exclusive(path, async () => 42, io())).toBe(42);
    await expect(lock.exclusive(path, async () => { await writeFile(path, 'other'); throw new Error('action failed'); }, io())).rejects.toThrow(AggregateError);
  });

  it('writes private files with a byte bound and no temporary artifacts', async () => {
    const directory = await root();
    const path = join(directory, 'a', 'b', 'data');
    await writePrivateFile(path, 'old');
    await writePrivateFile(path, 'new');
    expect((await readPrivateFile(path, 3))?.toString()).toBe('new');
    await expect(readPrivateFile(path, 2)).rejects.toThrow();
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
      expect((await stat(join(directory, 'a', 'b'))).mode & 0o777).toBe(0o700);
    }
    expect(await readdir(join(directory, 'a', 'b'))).toEqual(['data']);
  });

  it('registers and removes only a matching owner and roundtrips IPC metadata', async () => {
    const directory = await resolveDaemonConfigDirectory(await root());
    const owner = { pid: process.pid, identity: { startTime: 'darwin-start-v2:1234' }, version: 'test', cliPath: '/cli' };
    expect(await registerDaemonOwner(directory, owner, io())).toBe(true);
    expect(await registerDaemonOwner(directory, owner, io())).toBe(false);
    expect(await readDaemonOwner(directory)).toEqual(owner);
    await removeDaemonOwner(directory, { ...owner, pid: 123 }, signal());
    expect(await readDaemonOwner(directory)).toEqual(owner);
    const state = { protocolVersion: 1 as const, endpoint: conversationIpcEndpoint(directory, process.platform, 501), capability: 'a'.repeat(64), owner };
    await writeDaemonIpcState(directory, state);
    expect(await readDaemonIpcState(directory)).toEqual(state);
    await writeDaemonOwner(directory, owner);
    await removeDaemonOwner(directory, owner, signal());
    expect(await readDaemonOwner(directory)).toBeUndefined();
  });

  it('preserves the resident startup flag when registering and reading the daemon owner', async () => {
    const directory = await resolveDaemonConfigDirectory(await root());
    const owner = { pid: process.pid, identity: { startTime: 'darwin-start-v2:1234' }, version: 'test', cliPath: '/cli', resident: true };

    expect(await registerDaemonOwner(directory, owner, io())).toBe(true);
    expect(await readDaemonOwner(directory)).toEqual(owner);
  });

  it('publishes startup state before its owner and retains the winner’s state across registration attempts', async () => {
    const directory = await resolveDaemonConfigDirectory(await root());
    const owner = { pid: process.pid, identity: { startTime: 'darwin-start-v2:1234' }, version: 'test', cliPath: '/cli' };
    const contender = { ...owner, pid: owner.pid + 1 };
    const publications: string[] = [];
    injection.afterRename = (path) => { publications.push(path); };

    expect(await registerDaemonOwner(directory, owner, io())).toBe(true);
    expect(await registerDaemonOwner(directory, contender, io())).toBe(false);

    expect(publications).toEqual([join(directory, 'daemon-startup.json'), join(directory, 'daemon.json')]);
    expect(await readDaemonStartupDeadline(directory, owner)).toBeGreaterThan(Date.now());
    expect(await readDaemonStartupDeadline(directory, contender)).toBeUndefined();
    await expect(finishDaemonStartup(directory, contender)).rejects.toThrow();
    expect(await readDaemonStartupDeadline(directory, owner)).toBeGreaterThan(Date.now());
    await finishDaemonStartup(directory, owner);
    expect(await readDaemonStartupDeadline(directory, owner)).toBeUndefined();
    expect(await readDaemonOwner(directory)).toEqual(owner);
  });

  it('permits a later registration after startup state publication fails before owner publication', async () => {
    const directory = await resolveDaemonConfigDirectory(await root());
    const owner = { pid: process.pid, identity: { startTime: 'darwin-start-v2:1234' }, version: 'test', cliPath: '/cli' };
    injection.renameFailure = true;

    await expect(registerDaemonOwner(directory, owner, io())).rejects.toThrow('rename failed');
    expect(await readDaemonStartupDeadline(directory, owner)).toBeUndefined();
    expect(await readDaemonOwner(directory)).toBeUndefined();

    expect(await registerDaemonOwner(directory, owner, io())).toBe(true);
    expect(await readDaemonStartupDeadline(directory, owner)).toBeGreaterThan(Date.now());
    expect(await readDaemonOwner(directory)).toEqual(owner);
  });

  it.each([7_000, 30_001])('retains a separate startup write deadline after a slow publication and save (%d ms)', async (nextWriteMs) => {
    const directory = await resolveDaemonConfigDirectory(await root());
    const owner = { pid: process.pid, identity: { startTime: 'darwin-start-v2:1234' }, version: 'test', cliPath: '/cli' };
    expect(await registerDaemonOwner(directory, owner, io())).toBe(true);
    const writePrivateFile = privateFiles.writePrivateFile;
    let writeMs = 29_999;
    vi.spyOn(privateFiles, 'writePrivateFile').mockImplementation((path, content, signal, options) => writePrivateFile(path, content, signal, {
      ...options, beforePublish: async () => { await vi.advanceTimersByTimeAsync(writeMs); },
    }));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      await vi.advanceTimersByTimeAsync(93_000);
      await recordDaemonStartupProgress(directory, owner, signal());
      const previous = (await readDaemonStartupDeadline(directory, owner))!;

      await vi.advanceTimersByTimeAsync(93_000);
      writeMs = nextWriteMs;
      const next = recordDaemonStartupProgress(directory, owner, signal());
      if (nextWriteMs < 30_000) {
        await next;
        expect(await readDaemonStartupDeadline(directory, owner)).toBeGreaterThan(previous);
      } else {
        await expect(next).rejects.toMatchObject({ name: 'TimeoutError', message: 'I/O deadline exceeded' });
        expect(await readDaemonStartupDeadline(directory, owner)).toBe(previous);
      }
    } finally { vi.useRealTimers(); }
  });

  it('roundtrips resident owner metadata through IPC storage', async () => {
    const directory = await resolveDaemonConfigDirectory(await root());
    const owner = { pid: process.pid, identity: { startTime: 'darwin-start-v2:1234' }, version: 'test', cliPath: '/cli', resident: true };
    const state = { protocolVersion: 1 as const, endpoint: conversationIpcEndpoint(directory, process.platform, 501), capability: 'a'.repeat(64), owner };

    await writeDaemonIpcState(directory, state);

    expect(await readDaemonIpcState(directory)).toEqual(state);
  });

  it('persists log writes before close and rejects writes after close', async () => {
    const directory = await root();
    const logger = new DaemonLogger(directory);
    await logger.write('info', 'started');
    await logger.close();
    const names = await readdir(join(directory, 'daemon-logs'));
    expect(names).toHaveLength(1);
    expect(JSON.parse(await readFile(join(directory, 'daemon-logs', names[0]!), 'utf8'))).toMatchObject({ level: 'info', message: 'started' });
    await expect(logger.write('info', 'closed')).rejects.toThrow();
  });

  it('reads existing goal, task YAML, and manager inbox files with bounded asynchronous reads', async () => {
    const directory = await root();
    const repository = join(directory, 'repo');
    const files = new DaemonPersistedFiles(directory);
    await ensurePrivateDirectory(join(repository, '.takt', 'goals', goalId));
    await writePrivateFile(join(repository, '.takt', 'goals', goalId, 'goal.json'), JSON.stringify(goalRecord()));
    await writePrivateFile(join(repository, '.takt', 'tasks.yaml'), 'tasks:\n  - name: existing\n    status: running\n    owner_pid: 123\n    run_slug: run-1\n');
    const inbox = await files.inboxDirectory(repository);
    await writePrivateFile(join(inbox, 'registered.json'), JSON.stringify({ kind: 'registered', goalId, createdAt: '2026-11-03T00:00:00Z' }));
    expect((await files.readGoal(repository, goalId))?.id).toBe(goalId);
    expect(await files.readTasks(repository)).toEqual({ tasks: [{ name: 'existing', status: 'running', owner_pid: 123, run_slug: 'run-1' }] });
    expect(await files.readInboxEvent(repository, 'registered.json')).toMatchObject({ kind: 'registered', goalId });
    await expect(files.readInboxEvent(repository, '../outside.json')).rejects.toThrow();
  });

  it('reads existing Slack bindings and serializes writes to different bindings', async () => {
    const directory = await root();
    const binding = { channelId: 'C', parentTs: '1', questionId: '650e8400-e29b-41d4-a716-446655440001', target: { goalId, repositoryDirectory: '/repo' } };
    const hash = createHash('sha256').update('/repo').digest('hex');
    await writePrivateFile(join(directory, 'slack-inquiries', `${hash}.json`), JSON.stringify([binding]));
    const store = new SlackInquiryBindings(directory, '/repo');
    expect(await store.find('C', '1')).toEqual(binding);
    await Promise.all(['2', '3'].map((parentTs) => new SlackInquiryBindings(directory, '/repo').save({ ...binding, parentTs, questionId: `650e8400-e29b-41d4-a716-44665544000${parentTs}` })));
    expect(await store.find('C', '2')).toBeDefined();
    expect(await store.find('C', '3')).toBeDefined();
  });

  it('saves a Slack inquiry binding once after waiting to retry its storage lock', async () => {
    vi.useFakeTimers();
    const directory = await root();
    const repositoryDirectory = '/repo';
    const binding = { channelId: 'C', parentTs: '1', questionId: '650e8400-e29b-41d4-a716-446655440001',
      target: { goalId, repositoryDirectory } };
    const name = `${createHash('sha256').update(repositoryDirectory).digest('hex')}.json`;
    const path = join(directory, 'slack-inquiries', name);
    const unlock = await new FileAsyncLock().acquire(`${path}.lock`, io());
    const save = new SlackInquiryBindings(directory, repositoryDirectory).save(binding);
    void save.catch(() => undefined);
    try { await vi.advanceTimersByTimeAsync(30_000); }
    finally { await unlock(); }
    await vi.advanceTimersByTimeAsync(1_000);
    await save;
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual([binding]);
  }, 10_000);
});


describe('real asynchronous command process boundary', () => {
  it('returns a real Node command exit and bounded output without a provider', async () => {
    const result = await new AsyncCommand().run({ executable: process.execPath,
      args: ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exitCode = 7'],
      cwd: await root(), env: { ...process.env }, maxOutputBytes: 64 }, io());
    expect(result).toMatchObject({ code: 7, signal: null, truncated: false });
    expect(Buffer.from(result.stdout).toString()).toBe('out');
    expect(Buffer.from(result.stderr).toString()).toBe('err');
  });

  it('waits for actual process termination after cancellation at an explicit ready notification', async () => {
    const ready = deferred<ReturnType<typeof spawnModule.spawnManagedProcess>>();
    const actual = spawnModule.spawnManagedProcess;
    vi.spyOn(spawnModule, 'spawnManagedProcess').mockImplementation((...args) => {
      const managed = actual(...args); ready.resolve(managed); return managed;
    });
    const abort = new AbortController();
    const directory = await root();
    const run = new AsyncCommand().run({ executable: process.execPath,
      args: ['-e', 'process.stdout.write("ready"); setInterval(() => {}, 1000)'],
      cwd: directory, env: { ...process.env }, maxOutputBytes: 64 }, { signal: abort.signal, timeoutMs: 5000 });
    const rejected = expect(run).rejects.toThrow();
    const managed = await ready.promise;
    await once(managed.child.stdout!, 'data');
    abort.abort();
    await rejected;
    const exit = await managed.waitForExit();
    expect(exit.code !== null || exit.signal !== null).toBe(true);
    expect(() => process.kill(managed.child.pid!, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });

  it('cleans up a spawn error before rejecting', async () => {
    await expect(new AsyncCommand().run({ executable: join(await root(), 'missing-executable'), args: [],
      cwd: await root(), env: { ...process.env }, maxOutputBytes: 64 }, io())).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

async function savedTurns() {
  const directory = await root();
  const f = toolOwner(directory);
  const events = new FileEventStore(directory);
  await f.store.create(record());
  const state = { version: 0, assignment, session: { provider: 'codex', model: null, sessionId: null }, revision: 0, proposals: [], approvals: [] };
  const errors: unknown[] = [];
  return { f, events, errors,
    async begin(name: string, sequence: number, text = name) {
      const accepted = { ...event(name, sequence, text), conversationId: id };
      const identity = { conversationId: id, operationId: accepted.operationId, generation: 1 };
      await events.accept(accepted); await events.markStarted(accepted.eventId, identity);
      await f.owner.started({ turn: identity, event: accepted, state });
      return { accepted, identity };
    },
    async settle(accepted: AcceptedEvent, identity: TurnIdentity, outcome: TurnResult['outcome']) {
      const finished = { ...identity, event: accepted, outcome };
      await events.saveResult(accepted.eventId, finished); await f.owner.apply(finished); await events.markSettled(accepted.eventId, finished);
    },
    async useTool(identity: TurnIdentity, result: string) {
      await f.owner.progress(identity, toolEvent(identity, `use-${result}`, { type: 'tool_use', data: { id: result, tool: 'Read', input: { file_path: 'a.ts' } } }), signal());
      await f.owner.progress(identity, toolEvent(identity, `result-${result}`, { type: 'tool_result', data: { id: result, content: result, isError: false } }), signal());
    },
    async restoredLog() {
      await f.owner.close();
      const restarted = new DaemonConversations(new ConversationStateStore(directory), new DaemonRouting(directory), new DaemonNotifications(directory),
        async () => {}, (error) => { errors.push(error); }, new FileEventStore(directory));
      const snapshot = await restarted.snapshot(id, { toolHistory: true });
      const items = [];
      for await (const item of snapshot.items) items.push(item);
      snapshot.complete();
      const displayed = orderSnapshotItems(new Map(items.flatMap((item) => item.kind === 'state' || item.kind === 'remove' ? [] : [[snapshotItemKey(item), item] as const])));
      return displayed.flatMap((item) => item.kind === 'user_message' ? [`message:${item.message}`]
        : item.kind === 'tool_history' ? [`tool:${item.history.history.entries.map((entry) => entry.result).join()}`]
          : item.kind === 'turn_result' ? [`result:${item.result.kind}:${'message' in item.result ? item.result.message : ''}`] : []);
    },
  };
}

it('restores each settled turn result after its message and tools from a restarted daemon, and reads turns without a settled result', async () => {
  const saved = await savedTurns();
  const replied = await saved.begin('with tools', 1);
  await saved.useTool(replied.identity, 'read-result');
  await saved.settle(replied.accepted, replied.identity, { kind: 'completed', result: { kind: 'reply', message: 'Saved reply' } });
  const interrupted = await saved.begin('interrupted', 2);
  await saved.settle(interrupted.accepted, interrupted.identity, { kind: 'interrupted' });
  const settling = await saved.begin('settling', 3);
  await saved.events.saveResult(settling.accepted.eventId, { ...settling.identity, event: settling.accepted, outcome: { kind: 'completed', result: { kind: 'reply', message: 'Not yet applied' } } });
  await saved.begin('running', 4);

  expect(await saved.restoredLog()).toEqual([
    'message:with tools', 'tool:read-result', 'result:reply:Saved reply',
    'message:interrupted', 'result:error:Turn interrupted',
    'message:settling', 'message:running',
  ]);
  expect([...saved.f.errors, ...saved.errors]).toEqual([]);
});

it('restores only the turns from the last completed /clear onward, keeping the turns of a rejected /clear', async () => {
  const saved = await savedTurns();
  const cleared = { kind: 'completed', result: { kind: 'notice', message: 'Conversation cleared.' } } as const;
  const before = await saved.begin('before clear', 1);
  await saved.useTool(before.identity, 'before-tool');
  await saved.settle(before.accepted, before.identity, { kind: 'completed', result: { kind: 'reply', message: 'before reply' } });
  const firstClear = await saved.begin('/clear', 2);
  await saved.settle(firstClear.accepted, firstClear.identity, cleared);
  const middle = await saved.begin('between clears', 3);
  await saved.useTool(middle.identity, 'middle-tool');
  await saved.settle(middle.accepted, middle.identity, { kind: 'completed', result: { kind: 'reply', message: 'middle reply' } });
  const secondClear = await saved.begin(' /clear ', 4);
  await saved.settle(secondClear.accepted, secondClear.identity, cleared);
  const after = await saved.begin('after clear', 5);
  await saved.useTool(after.identity, 'after-tool');
  await saved.settle(after.accepted, after.identity, { kind: 'completed', result: { kind: 'reply', message: 'after reply' } });
  const rejectedClear = await saved.begin('rejected clear', 6, '/clear');
  await saved.settle(rejectedClear.accepted, rejectedClear.identity, { kind: 'completed',
    result: { kind: 'error', code: 'registration_recovery', message: 'Recovery required' } });

  expect(await saved.restoredLog()).toEqual([
    'message: /clear ', 'result:notice:Conversation cleared.',
    'message:after clear', 'tool:after-tool', 'result:reply:after reply',
    'message:/clear', 'result:error:Recovery required',
  ]);
  expect([...saved.f.errors, ...saved.errors]).toEqual([]);
});

type ToolEventBody = Omit<ConversationToolEvent['event'], 'toolActivity'>;
function toolEvent(identity: TurnIdentity, eventId: string, body: ToolEventBody): ConversationToolEvent {
  return { kind: 'tool_event', eventId, event: { ...body,
    toolActivity: { callId: 'call', operationId: identity.operationId, generation: identity.generation } } as ConversationToolEvent['event'] };
}
function toolOwner(directory: string) {
  const store = new ConversationStateStore(directory);
  const outputs: Array<{ output: PortOutput; version: OutputVersion }> = [];
  const errors: unknown[] = [];
  const owner = new DaemonConversations(store, new DaemonRouting(directory), new DaemonNotifications(directory),
    async (_conversation, output, version) => { outputs.push({ output, version }); }, (error) => { errors.push(error); }, new FileEventStore(directory));
  const accepted = (identity: TurnIdentity): AcceptedEvent => ({ ...event(identity.operationId, identity.generation),
    conversationId: identity.conversationId, operationId: identity.operationId });
  return { store, owner, outputs, errors,
    startedKey() { return outputs.flatMap(({output}) => output.kind === 'tool_started' ? [output.entry.key] : [])[0]!; },
    start(identity: TurnIdentity) {
      owner.started({ turn: identity, event: accepted(identity), state: { version: 0, assignment,
        session: { provider: 'codex', model: null, sessionId: null }, revision: 0, proposals: [], approvals: [] } });
    },
    finish(identity: TurnIdentity) {
      return owner.apply({ ...identity, event: accepted(identity), outcome: { kind: 'completed', result: { kind: 'reply', message: 'done' } } });
    },
    async snapshotHistory() {
      const snapshot = await owner.snapshot(id, { toolHistory: true });
      const items = [];
      for await (const item of snapshot.items) items.push(item);
      snapshot.complete();
      const history = items.find((item) => item.kind === 'tool_history');
      return history?.kind === 'tool_history' ? history.history : undefined;
    },
    toolOutputs() { return outputs.map(({ output }) => output).filter((output) => output.kind !== 'user_message' && output.kind !== 'running' ); },
    streamedText(key: string) {
      return outputs.flatMap(({ output }) => output.kind === 'tool_output' && output.key === key
        ? [output.text] : []).join('');
    },
  };
}
const toolHistoryFile = (directory: string) => join(directory, 'conversation-tool-history', `${id}.jsonl`);
const toolHistoryLine = (value: unknown) => `${JSON.stringify(value)}\n`;
const savedToolEntry = (key: string, toolId: string) => ({ key, toolId, tool: 'Read', input: {}, output: '', result: toolId,
  status: 'success' as const, association: 'matched' as const, context: { callId: 'call', operationId: turn.operationId, generation: turn.generation } });

it('reads only appended tool history bytes and shares concurrent reads without duplicating entries', async () => {
  const directory = await root();
  const writer = new ConversationStateStore(directory);
  const reader = new ConversationStateStore(directory);
  const release = reader.retainHistory(id);
  const first = { ...savedToolEntry('first', 'first'), input: { nested: { path: 'before.ts' } } };
  await writer.appendCompletedTool(turn, first);
  const expected = [{ operationId: turn.operationId, generation: turn.generation, finished: true, history: { entries: [first] } }];
  expect(await reader.readToolHistories(id)).toEqual(expected);
  expect(injection.toolReadBytes).toBe((await stat(toolHistoryFile(directory))).size);

  injection.toolReadBytes = 0;
  expect(await reader.readToolHistories(id)).toEqual(expected);
  expect(await reader.readToolHistories(id)).toEqual(expected);
  expect(injection.toolReadBytes).toBe(0);

  const next = { ...turn, generation: 2 };
  const second = { ...savedToolEntry('second', 'second'), context: { callId: 'next', operationId: next.operationId, generation: 2 } };
  const previousSize = (await stat(toolHistoryFile(directory))).size;
  await writer.appendCompletedTool(next, second);
  await writer.appendCompletedTool(next, second);
  const appendedSize = (await stat(toolHistoryFile(directory))).size - previousSize;
  const updated = [...expected, { operationId: next.operationId, generation: 2, finished: true, history: { entries: [second] } }];
  const concurrent = await Promise.all([reader.readToolHistories(id), reader.readToolHistories(id), reader.readToolHistories(id)]);
  for (const history of concurrent) expect(history).toEqual(updated);
  expect(injection.toolReadBytes).toBe(appendedSize);

  const returned = concurrent[0]![0]!.history.entries[0]!;
  returned.result = 'changed';
  returned.input.nested = { path: 'changed.ts' };
  concurrent[0]![0]!.history.entries.length = 0;
  expect(await reader.readToolHistories(id)).toEqual(updated);
  expect(injection.toolReadBytes).toBe(appendedSize);
  release();
});

it('retains incomplete UTF-8 bytes until a complete tool history line is appended exactly once', async () => {
  const directory = await root();
  const store = new ConversationStateStore(directory);
  const release = store.retainHistory(id);
  const first = { ...savedToolEntry('first', 'first'), result: '前\n後' };
  await store.appendCompletedTool(turn, first);
  const entries = async () => (await store.readToolHistories(id)).flatMap((history) => history.history.entries);
  expect(await entries()).toEqual([first]);
  const second = { ...savedToolEntry('second', 'second'), result: '追加' };
  const bytes = Buffer.from(toolHistoryLine({ kind: 'completed', entry: second }));
  const split = bytes.indexOf(Buffer.from('追')) + 1;
  expect(split).toBeGreaterThan(1);
  await appendFile(toolHistoryFile(directory), bytes.subarray(0, split));
  expect(await entries()).toEqual([first]);
  await appendFile(toolHistoryFile(directory), bytes.subarray(split, -1));
  expect(await entries()).toEqual([first]);
  await appendFile(toolHistoryFile(directory), '\n');
  expect(await entries()).toEqual([first, second]);
  expect(await entries()).toEqual([first, second]);
  release();
});

it('ignores invalid and unfinished tool rows across repeated reads while retaining valid history', async () => {
  const directory = await root();
  const store = new ConversationStateStore(directory);
  const release = store.retainHistory(id);
  const first = savedToolEntry('first', 'first');
  await store.appendCompletedTool(turn, first);
  expect((await store.readToolHistories(id))[0]!.history.entries).toEqual([first]);
  await appendFile(toolHistoryFile(directory), '\n{\n' + toolHistoryLine({ kind: 'completed', entry: {} })
    + toolHistoryLine({ kind: 'completed', entry: { ...first, key: 'running', status: 'running' } })
    + toolHistoryLine({ kind: 'completed', entry: { ...first, key: 'missing-context', context: { callId: 'call' } } })
    + '{"kind":"completed"');
  const before = await readFile(toolHistoryFile(directory));
  for (let index = 0; index < 3; index++) {
    expect((await store.readToolHistories(id))[0]!.history.entries).toEqual([first]);
  }
  expect(await readFile(toolHistoryFile(directory))).toEqual(before);
  release();
});

it.each(['removed', 'replaced', 'truncated'] as const)('discards cached tool history when its file is %s', async (change) => {
  const directory = await root();
  const store = new ConversationStateStore(directory);
  const release = store.retainHistory(id);
  const first = { ...savedToolEntry('first', 'first'), result: 'original'.repeat(100) };
  await store.appendCompletedTool(turn, first);
  expect((await store.readToolHistories(id))[0]!.history.entries).toEqual([first]);
  const second = { ...savedToolEntry('other', 'other'), result: change === 'replaced' ? first.result : 'short' };
  const content = '\n' + toolHistoryLine({ kind: 'completed', entry: second });
  const path = toolHistoryFile(directory);
  if (change === 'removed') {
    await rm(path);
    expect(await store.readToolHistories(id)).toEqual([]);
    await new ConversationStateStore(directory).appendCompletedTool(turn, second);
  } else if (change === 'replaced') {
    const previousSize = (await stat(path)).size;
    await writePrivateFile(path, content);
    expect((await stat(path)).size).toBe(previousSize);
  } else {
    await writeFile(path, content);
  }
  expect((await store.readToolHistories(id))[0]!.history.entries).toEqual([second]);
  expect((await store.readToolHistories(id))[0]!.history.entries).toEqual([second]);
  release();
});

it('retries unread appended tool history after a read failure without losing or duplicating entries', async () => {
  const directory = await root();
  const writer = new ConversationStateStore(directory);
  const reader = new ConversationStateStore(directory);
  const release = reader.retainHistory(id);
  const first = savedToolEntry('first', 'first');
  const second = savedToolEntry('second', 'second');
  await writer.appendCompletedTool(turn, first);
  expect((await reader.readToolHistories(id))[0]!.history.entries).toEqual([first]);
  await writer.appendCompletedTool(turn, second);
  injection.failToolRead = true;
  await expect(reader.readToolHistories(id)).rejects.toThrow('history read failed');
  expect((await reader.readToolHistories(id))[0]!.history.entries).toEqual([first, second]);
  expect((await reader.readToolHistories(id))[0]!.history.entries).toEqual([first, second]);
  release();
});


it('masks both earlier and newly discovered input values in subsequent output chunks', async () => {
  const f = toolOwner(await root());
  await f.store.create(record()); f.start(turn);
  await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: { token: 'normalization-secret' } } }), signal());
  for (let index = 0; index < 20; index++) await f.owner.progress(turn, toolEvent(turn, `output-${index}`,
    { type: 'tool_output', data: { id: 'tool', tool: 'Bash', output: 'progress normalization-secret\n' } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'next-use', { type: 'tool_use', data: { id: 'next', tool: 'Bash', input: { token: 'another-private-value' } } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'after-input-change', { type: 'tool_output', data: { id: 'tool', tool: 'Bash', output: 'normalization-secret another-private-value\n' } }), signal());
  for (const secret of ['normalization-secret', 'another-private-value']) expect(JSON.stringify(f.toolOutputs())).not.toContain(secret);
});

it.each([
  { name: 'OSC/BEL', start: '\x1b]52;c;', body: 'private-osc-data'.repeat(20), end: '\x07' },
  { name: 'OSC/ST', start: '\x1b]52;c;', body: 'private-osc-data'.repeat(20), end: '\x1b\\' },
  { name: 'CSI', start: '\x1b[', body: '123;'.repeat(100), end: 'm' },
])('keeps unfinished OSC or CSI data out of visible output: $name', async ({ start, body, end }) => {
  const f = toolOwner(await root());
  await f.store.create(record()); f.start(turn);
  await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'osc', tool: 'Bash', input: {} } }), signal());
  const chunks = [start, ...Array.from({ length: 40 }, () => body)];
  for (const [index, output] of chunks.entries()) await f.owner.progress(turn, toolEvent(turn, `osc-${index}`,
    { type: 'tool_output', data: { id: 'osc', tool: 'Bash', output } }), signal());
  expect(JSON.stringify(f.toolOutputs())).not.toContain(body);
  await f.owner.progress(turn, toolEvent(turn, 'osc-end', { type: 'tool_output', data: { id: 'osc', tool: 'Bash', output: end + 'safe\n' } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'completed', { type: 'tool_result', data: { id: 'osc', content: '', isError: false } }), signal());
  expect((await f.snapshotHistory())?.history.entries[0]?.output).toBe('safe\n');
});

it('keeps a long nonmatching output suffix unchanged at tool completion', async () => {
  const f = toolOwner(await root());
  await f.store.create(record()); f.start(turn);
  const token = 'ab'.repeat(4000) + 'd';
  await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: { token } } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'output', { type: 'tool_output', data: { id: 'tool', tool: 'Bash', output: 'ab'.repeat(4000) + 'c' } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'result', { type: 'tool_result', data: { id: 'tool', content: '', isError: false } }), signal());
  expect((await f.snapshotHistory())?.history.entries[0]?.output).toBe('ab'.repeat(4000) + 'c');
});

it('masks credentials found in the committed output span before delivery and persistence', async () => {
  const directory = await root();
  const f = toolOwner(directory);
  await f.store.create(record()); f.start(turn);
  await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'output', { type: 'tool_output', data: { id: 'tool', tool: 'Bash', output: 'using abc123secretvalue password=abc123secretvalue\n' } }), signal());
  const key = f.startedKey();
  expect(f.streamedText(key)).toBe('using [REDACTED] password=[REDACTED]\n');
  await f.owner.progress(turn, toolEvent(turn, 'result', { type: 'tool_result', data: { id: 'tool', content: '', isError: false } }), signal());
  await f.finish(turn);
  expect(JSON.stringify(f.toolOutputs())).not.toContain('abc123secretvalue');
  expect(await readFile(toolHistoryFile(directory), 'utf8')).not.toContain('abc123secretvalue');
});

it.each(['input-only-secret', 'input-\x1b[31monly-secret'])('masks tool input before publishing or saving it while retaining input secrets for output redaction: %j', async (token) => {
  const directory = await root();
  const f = toolOwner(directory);
  await f.store.create(record()); f.start(turn);
  const input = { command: 'echo input-only-secret', api_key: token, nested: { note: 'input-only-secret' } };
  await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'tool', tool: 'Bash', input } }), signal());
  expect(JSON.stringify(f.toolOutputs())).not.toContain('input-only-secret');
  expect(await readEntirePrivateFile(toolHistoryFile(directory))).toBeUndefined();
  await f.owner.progress(turn, toolEvent(turn, 'output', { type: 'tool_output', data: { id: 'tool', tool: 'Bash', output: 'using input-only-secret\n' } }), signal());
  const running = (await f.snapshotHistory())!.history.entries[0]!;
  expect(running).toMatchObject({ toolId: 'tool', status: 'running', output: '', input: { command: 'echo [REDACTED]', api_key: '[REDACTED]' } });
  expect(JSON.stringify(running)).not.toContain('input-only-secret');
  await f.owner.progress(turn, toolEvent(turn, 'result', { type: 'tool_result', data: { id: 'tool', content: 'using input-only-secret', isError: false } }), signal());
  await f.finish(turn);
  for (const value of [JSON.stringify(f.toolOutputs()), JSON.stringify(await f.snapshotHistory()), await readFile(toolHistoryFile(directory), 'utf8')]) {
    expect(value).not.toContain('input-only-secret');
    expect(value).toContain('[REDACTED]');
  }
  expect(input.api_key).toBe(token);
});

it.each(['token=opaque echo opaque\n', 'echo opaque token=opaque\n'])(
  'applies same-body discoveries throughout delivered and persisted completed results: %j', async (content) => {
    const directory = await root();
    const f = toolOwner(directory);
    await f.store.create(record());
    f.start(turn);
    await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'probe', tool: 'Bash', input: {} } }), signal());
    await f.owner.progress(turn, toolEvent(turn, 'output', { type: 'tool_output', data: { id: 'probe', tool: 'Bash', output: 'token=opaque echo opaque\n' } }), signal());
    const key = f.startedKey();
    expect(f.streamedText(key)).toBe('token=[REDACTED] echo [REDACTED]\n');
    await f.owner.progress(turn, toolEvent(turn, 'result', { type: 'tool_result', data: { id: 'probe', content, isError: false } }), signal());
    const expected = content.replaceAll('opaque', '[REDACTED]');
    expect(f.toolOutputs().at(-1)).toMatchObject({ kind: 'tool_completed', entry: { key, status: 'success', result: expected } });
    await f.finish(turn);
    expect((await f.snapshotHistory())!.history.entries[0]!.result).toBe(expected);
    expect((await f.store.readToolHistories(id)).at(-1)!.history.entries[0]!.result).toBe(expected);
    expect(await readFile(toolHistoryFile(directory), 'utf8')).not.toContain('opaque');
  },
);

it('masks a split tool-input secret and holds an unterminated suffix until completion', async () => {
  const directory = await root();
  const f = toolOwner(directory);
  await f.store.create(record());
  f.start(turn);
  const secret = 'live-secret-0123456789abcdef';
  await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'deploy', tool: 'Bash', input: { api_key: secret } } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'output-1', { type: 'tool_output', data: { id: 'deploy', tool: 'Bash', output: `using ${secret.slice(0, 12)}` } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'output-2', { type: 'tool_output', data: { id: 'deploy', tool: 'Bash', output: `${secret.slice(12)} now\ndeploying` } }), signal());
  const key = f.startedKey();

  expect(f.streamedText(key)).toBe('using [REDACTED] now\n');
  for (const output of f.toolOutputs()) {
    if (output.kind === 'tool_started') expect(output.entry.output).toBe('');
  }
  await f.owner.progress(turn, toolEvent(turn, 'result', { type: 'tool_result', data: { id: 'deploy', content: '', isError: false } }), signal());
  const completed = f.toolOutputs().at(-1);
  expect(completed).toMatchObject({ kind: 'tool_completed', entry: { key, status: 'success', output: 'using [REDACTED] now\ndeploying' } });
});

it.each(splitSecretScenarios.flatMap((scenario) => [
  { known: false, input: { command: 'cat deploy.env' } },
  { known: true, input: { command: 'cat deploy.env', api_key: 'seed-secret' } },
].map(({ known, input }) => ({ scenario, known, input }))))(
  'does not deliver any part of a secret that output chunks split in the middle of the value: $scenario.name (known=$known)',
  async ({ scenario, input }) => {
    const directory = await root();
    const f = toolOwner(directory);
    await f.store.create(record());
    f.start(turn);
    await f.owner.progress(turn, toolEvent(turn, 'use', { type: 'tool_use', data: { id: 'env', tool: 'Bash', input } }), signal());
    for (const [index, output] of scenario.chunks.entries()) {
      await f.owner.progress(turn, toolEvent(turn, `output-${index}`, { type: 'tool_output', data: { id: 'env', tool: 'Bash', output } }), signal());
    }
    const key = f.startedKey();

    const text = scenarioText(scenario);
    expect(f.streamedText(key)).toBe(sensitiveText.sanitizeSensitiveTextWithKnownValues(text, text));
    await f.owner.progress(turn, toolEvent(turn, 'result', { type: 'tool_result', data: { id: 'env', content: '', isError: false } }), signal());
    await f.finish(turn);
    const delivered = f.toolOutputs().flatMap((output) => output.kind === 'tool_output' ? [output.text]
      : output.kind === 'tool_completed' || output.kind === 'tool_started' ? [output.entry.output] : []);
    const saved = await readFile(toolHistoryFile(directory), 'utf8');
    for (const text of [f.streamedText(key), ...delivered, saved]) expect(secretFragmentsIn(text, scenario)).toEqual([]);
  },
);

it('skips malformed and invalid history rows without deleting valid entries or changing the file', async () => {
  const directory = await root(); const f = toolOwner(directory); await f.store.create(record());
  const first = savedToolEntry('first', 'first-tool');
  const last = savedToolEntry('last', 'last-tool');
  await f.store.appendCompletedTool(turn, first);
  await appendFile(toolHistoryFile(directory), '{\n' + toolHistoryLine({ kind: 'completed', entry: {} })
    + toolHistoryLine({ kind: 'completed', entry: { ...first, context: { callId: first.context.callId } } }));
  await f.store.appendCompletedTool(turn, last);
  const before = await readFile(toolHistoryFile(directory), 'utf8');
  for (const owner of [f, toolOwner(directory)]) {
    expect((await owner.snapshotHistory())!.history.entries).toEqual([first, last]);
    expect(await readFile(toolHistoryFile(directory), 'utf8')).toBe(before);
  }
});

it('persists completed entries only, bounds saved output and never restores running entries after restart', async () => {
  const directory = await root(); const f = toolOwner(directory); await f.store.create(record()); f.start(turn);
  await f.owner.progress(turn, toolEvent(turn, 'start', { type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'partial', { type: 'tool_output', data: { id: 'tool', tool: 'Bash', output: 'HEAD\n' + 'x'.repeat(2 * 1024 * 1024) + '\nTAIL' } }), signal());
  expect(await readEntirePrivateFile(toolHistoryFile(directory))).toBeUndefined();
  expect(await new ConversationStateStore(directory).readToolHistories(id)).toEqual([]);
  await f.owner.progress(turn, toolEvent(turn, 'complete', { type: 'tool_result', data: { id: 'tool', content: '', isError: false } }), signal());
  const delivered = f.toolOutputs().find((output) => output.kind === 'tool_completed');
  if (delivered?.kind !== 'tool_completed') throw new Error('Expected completed entry');
  expect(Buffer.byteLength(delivered.entry.output)).toBeLessThanOrEqual(1024 * 1024);
  const rows = (await readFile(toolHistoryFile(directory), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as {kind: string});
  expect(rows).toHaveLength(1); expect(rows[0]!.kind).toBe('completed');
  const saved = (await new ConversationStateStore(directory).readToolHistories(id)).at(-1);
  const entry = saved!.history.entries[0]!;
  expect(Buffer.byteLength(entry.output)).toBeLessThanOrEqual(64 * 1024);
  expect(entry.output.startsWith('HEAD\n')).toBe(true); expect(entry.output.endsWith('\nTAIL')).toBe(true);
  await f.owner.progress(turn, toolEvent(turn, 'unfinished', { type: 'tool_use', data: { id: 'unfinished', tool: 'Bash', input: {} } }), signal());
  const restarted = toolOwner(directory);
  const history = await restarted.snapshotHistory();
  expect(history!.history.entries.map((entry) => entry.toolId)).toEqual(['tool']);
});

it('bounds the saved result to 64 KiB while keeping its head and tail', async () => {
  const directory = await root(); const f = toolOwner(directory); await f.store.create(record()); f.start(turn);
  await f.owner.progress(turn, toolEvent(turn, 'start', { type: 'tool_use', data: { id: 'tool', tool: 'Bash', input: {} } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'complete', { type: 'tool_result',
    data: { id: 'tool', content: 'HEAD\n' + 'x'.repeat(256 * 1024) + '\nTAIL', isError: false } }), signal());
  const entry = (await new ConversationStateStore(directory).readToolHistories(id)).at(-1)!.history.entries[0]!;
  expect(Buffer.byteLength(entry.result!)).toBeLessThanOrEqual(64 * 1024);
  expect(entry.result!.startsWith('HEAD\n')).toBe(true); expect(entry.result!.endsWith('\nTAIL')).toBe(true);
});

it.each(['before write', 'partial write'] as const)('retains a completed entry after failed result persistence (%s) and retries it with the next append', async (failureMode) => {
  const directory = await root();
  const f = toolOwner(directory);
  await f.store.create(record()); f.start(turn);
  await f.owner.progress(turn, toolEvent(turn, 'saved-use', { type: 'tool_use', data: { id: 'saved', tool: 'Read', input: {} } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'saved-result', { type: 'tool_result', data: { id: 'saved', content: 'Already persisted', isError: false } }), signal());
  const retained = 'retained output' + 'x'.repeat(20_000);
  await f.owner.progress(turn, toolEvent(turn, 'start', { type: 'tool_use', data: { id: 'first', tool: 'Bash', input: {} } }), signal());
  await f.owner.progress(turn, toolEvent(turn, 'output', { type: 'tool_output', data: { id: 'first', tool: 'Bash', output: retained } }), signal());
  const failure = new Error('History append unavailable');
  if (failureMode === 'before write') vi.spyOn(f.store, 'appendCompletedTool').mockRejectedValueOnce(failure);
  else vi.spyOn(privateFiles, 'appendPrivateFile').mockImplementationOnce(async (path, content) => {
    const bytes = Buffer.from(content);
    await appendFile(path, bytes.subarray(0, Math.floor(bytes.length / 2)));
    throw failure;
  });
  await f.owner.progress(turn, toolEvent(turn, 'result', { type: 'tool_result', data: { id: 'first', content: '', isError: false } }), signal());
  await expect(f.finish(turn)).resolves.toBeUndefined();
  expect(f.errors).toEqual([failure]);
  expect(f.toolOutputs()).toContainEqual(expect.objectContaining({ kind: 'tool_completed', entry: expect.objectContaining({ toolId: 'first', output: retained }) }));
  expect((await f.snapshotHistory())!.history.entries).toMatchObject([{ toolId: 'saved' }, { toolId: 'first', output: retained }]);
  expect((await f.store.readToolHistories(id)).at(-1)!.history.entries.map((entry) => entry.toolId)).toEqual(['saved']);
  const next = { ...turn, operationId: randomUUID(), generation: turn.generation + 1 };
  f.start(next);
  await f.owner.progress(next, toolEvent(next, 'start-next', { type: 'tool_use', data: { id: 'next', tool: 'Read', input: {} } }), signal());
  expect((await f.snapshotHistory())!.history.entries.find((entry) => entry.toolId === 'first')).toMatchObject({ toolId: 'first', output: retained });
  await f.owner.progress(next, toolEvent(next, 'result-next', { type: 'tool_result', data: { id: 'next', content: 'next result', isError: false } }), signal());
  await f.finish(next);
  const histories = await new ConversationStateStore(directory).readToolHistories(id);
  expect(histories.flatMap((history) => history.history.entries.map((entry) => entry.toolId))).toEqual(['saved', 'first', 'next']);
  expect((await toolOwner(directory).snapshotHistory())!.history.entries.find((entry) => entry.toolId === 'first')).toMatchObject({ toolId: 'first', output: retained });
});

it('sends committed appended chunks and retains bounded head/tail output on completion', async () => {
  const f = toolOwner(await root());
  await f.store.create(record()); f.start(turn);
  await f.owner.progress(turn, toolEvent(turn, 'long-use', { type: 'tool_use', data: { id: 'long', tool: 'Bash', input: { command: 'npm test' } } }), signal());
  const delivered = f.toolOutputs().length;
  const chunk = `${'o'.repeat(1023)}\n`;
  const count = 3000;
  for (let index = 0; index < count; index++) {
    await f.owner.progress(turn, toolEvent(turn, `long-output-${index}`, { type: 'tool_output', data: { id: 'long', tool: 'Bash', output: chunk } }), signal());
  }
  const updates = f.toolOutputs().slice(delivered);
  expect(updates).toHaveLength(count);
  for (const update of updates) expect(Buffer.byteLength(JSON.stringify(update))).toBeLessThan(chunk.length + 1024);
  expect(f.streamedText(f.startedKey())).toBe(chunk.repeat(count));
  await f.owner.progress(turn, toolEvent(turn, 'long-result', { type: 'tool_result', data: { id: 'long', content: '', isError: false } }), signal());
  const entry = (await f.snapshotHistory())!.history.entries[0]!;
  expect(entry).toMatchObject({ toolId: 'long', status: 'success' });
  expect(Buffer.byteLength(entry.output)).toBeLessThanOrEqual(RETAINED_TOOL_OUTPUT_BYTES);
  expect(entry.output.startsWith(chunk)).toBe(true);
  expect(entry.output.endsWith(chunk)).toBe(true);
  expect(f.errors).toEqual([]);
});
