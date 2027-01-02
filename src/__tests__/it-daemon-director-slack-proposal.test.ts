import { execFileSync } from 'node:child_process';
import { mkdir, realpath, writeFile, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import type { KnownBlock } from '@slack/types';
import { WebClient, WebAPIPlatformError } from '@slack/web-api';
import type { TurnRunner } from '../core/daemon/ports.js';
import type { TurnOutcome, TurnResult } from '../core/daemon/messages.js';
import { startDaemon } from '../features/daemon/runDaemon.js';
import { createConversationTurnService } from '../features/manager/conversationService.js';
import * as proposalVerification from '../features/manager/proposalFormalVerification.js';
import type { PreparedConversationRuntime } from '../features/manager/conversationRuntime.js';
import type { ConversationCommand, PortOutput } from '../features/manager/conversationPort.js';
import { makeGoalRequest } from '../features/manager/goalProposalRequest.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import { buildSlackGoalProposal, SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT } from '../features/manager/slackGoalProposal.js';
import { getLabel } from '../shared/i18n/index.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { ProposalDeliveries } from '../infra/daemon/proposalDeliveries.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import { EventRecordSchema } from '../infra/daemon/eventRecord.js';
import { GoalStore } from '../infra/goals/store.js';
import { readManagerEvents } from '../infra/goals/events.js';
import * as slackClient from '../infra/slack/client.js';
import type { SlackClient, SlackEvent } from '../infra/slack/client.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';
import { humanTurnText } from './helpers/daemon-turn.js';
import { registerDirectorGoal } from '../features/manager/directorGoalRegistration.js';
import { conversationLog, conversationPage } from '../features/web-ui/director-view-data.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { GitHubProvider } from '../infra/github/GitHubProvider.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); }
});
const id = conversationId({ kind: 'daemon' });
const summary = { objective: '記事一覧', outOfScope: ['記事編集'], acceptanceCriteria: ['公開記事を一覧できる'], constraints: [],
  startBranch: 'main', integrationBranch: 'main' };
function buttons(blocks: readonly KnownBlock[]) {
  return blocks.flatMap((block) => block.type === 'actions' ? block.elements.filter((element) => element.type === 'button') : []);
}

async function fixture(managerDecision?: 'goal' | 'return') {
  const directory = getGlobalConfigDir();
  const repository = join(directory, 'blog');
  await mkdir(join(repository, '.takt'), { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repository, stdio: 'pipe' });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgSign=false',
    'commit', '--allow-empty', '-m', 'fixture'], { cwd: repository, stdio: 'pipe' });
  await writeFile(join(directory, 'config.yaml'), 'provider: mock\nlanguage: ja\nmanager:\n  auto_run: false\ndirector:\n  slack:\n    channel_id: C0DIR\n    allowed_user_ids: [U_ALLOWED]\n');
  await writeFile(join(repository, '.takt', 'config.yaml'), 'provider: mock\nmanager:\n  auto_run: false\n');
  await registerProject({ globalConfigDirectory: directory, projectDirectory: repository, command: 'manager', managerUsed: true });
  const root = await realpath(repository);
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: root });
  const store = new ConversationStateStore(directory);
  await store.create({ ...directorConversationRecord(), revision: 3 });
  const client = {
    start: vi.fn<SlackClient['start']>().mockResolvedValue(undefined),
    postMessage: vi.fn<SlackClient['postMessage']>(),
    updateMessage: vi.fn<SlackClient['updateMessage']>(),
    postThreadMessage: vi.fn<SlackClient['postThreadMessage']>().mockResolvedValue({ kind: 'delivered' }),
    stopAccepting: vi.fn<SlackClient['stopAccepting']>(), close: vi.fn<SlackClient['close']>().mockResolvedValue(undefined),
  };
  const posts = new Map<string, { text: string; blocks: KnownBlock[] }>();
  client.postMessage.mockImplementation(async (_channel, text, blocks) => {
    const parentTs = posts.size === 0 ? 'posted' : `posted-${posts.size + 1}`;
    posts.set(parentTs, { text, blocks });
    return { kind: 'delivered', parentTs };
  });
  client.updateMessage.mockImplementation(async (thread, text, blocks) => {
    posts.set(thread.parentTs, { text, blocks });
    return { kind: 'delivered' };
  });
  vi.spyOn(slackClient, 'createSlackClient').mockReturnValue(client);
  const errors: string[] = [];
  const restore = installDaemonErrorLog(async (message) => { errors.push(message); });
  cleanups.push(async () => { restore(); });
  const execute = vi.fn<PreparedConversationRuntime['executor']['execute']>().mockImplementation(async (input) => ({
    proposalAction: input.eventTurn ? null : { kind: 'create' },
    message: input.eventTurn ? '' : '登録案を確認してください', summary: input.eventTurn ? null : { ...summary, managerId, repositoryDirectory: root }, sessionId: undefined, assignment: undefined,
  }));
  const createBusiness = () => createConversationTurnService(directory, {
    async resolve(assignment) { return { provider: 'mock', model: null, language: 'ja', contextKey: 'test',
      executor: assignment.kind === 'daemon' ? { execute } : { async execute(input) {
        if (managerDecision !== undefined && input.directorRegistration !== undefined) {
          await registerDirectorGoal(directory, assignment, input.directorRegistration,
            managerDecision === 'goal' ? { kind: 'goal' } : { kind: 'return', reason: '担当範囲の見直しが必要です' }, input.abortSignal!);
        }
        return { message: '作業を開始します', summary: null, sessionId: undefined, assignment: undefined };
      } } }; },
    async close() {},
  });
  const operations = new Set<Promise<void>>();
  const failures: unknown[] = [];
  const results: TurnResult[] = [];
  const options: Parameters<typeof startDaemon>[0] = { configDirectory: directory,
    owner: { pid: process.pid, identity: { startTime: 'fixture' }, version: 'test', cliPath: '/daemon.js' },
    tokens: { appToken: 'xapp-test', botToken: 'xoxb-test' }, signal: new AbortController().signal,
    runnerFactory(bus): TurnRunner {
      const business = createBusiness();
      return {
        start(value, signal) {
          const operation = (async () => {
            return business.execute(value, { signal,
              request: (request) => bus.request(value.turn, request, signal),
              progress: (message) => bus.post({ kind: 'turn_progress', turn: value.turn, message }),
            });
          })().catch((error: unknown): TurnOutcome => {
            failures.push(error);
            return { kind: 'failed', message: String(error) };
          }).then((outcome) => {
            results.push({ ...value.turn, event: value.event, outcome });
            return bus.post({ kind: 'turn_finished', turn: value.turn, outcome });
          });
          operations.add(operation);
          void operation.then(() => { operations.delete(operation); }, (error: unknown) => { operations.delete(operation); failures.push(error); });
        },
        interrupt() {}, resultCommitted() {}, async close() { await Promise.all([...operations]); },
      };
    },
  };
  async function start() {
    const instance = await startDaemon(options);
    cleanups.push(instance.close);
    // 自動見回りを止め、人の操作で発生した出来事だけを観測する。
    await instance.watchers.drain();
    await instance.watchers.close();
    return instance;
  }
  let daemon = await start();
  const outputs: PortOutput[] = [];
  const delivery = { async deliver(_id: string, output: PortOutput) { outputs.push(output); return { kind: 'delivered' as const }; } };
  const selected = await createTuiConversationPort(directory, delivery).resolve({ kind: 'daemon' });
  let opened = await daemon.input.open(selected, delivery);
  opened.read.cancel();
  async function drain() {
    await daemon.dispatcher.drain();
    await Promise.all([...operations]);
    expect(failures).toEqual([]);
  }
  async function settled() {
    do { await drain(); } while (daemon.dispatcher.activeTurnCount > 0);
    await daemon.conversations.close();
  }
  async function resume() {
    daemon = await start();
    opened = await daemon.input.open(selected, delivery);
    opened.read.cancel();
  }
  return { directory, repository: root, managerId, client, posts, execute, store, outputs, results, errors, drain, settled, resume,
    submit: (command: ConversationCommand) => daemon.input.submit({ attachmentId: opened.attachmentId,
      requestId: randomUUID(), speaker: selected.speaker, command }),
    state: async () => (await store.read(id))!.state,
    goals: () => new GoalStore(root).list(),
    async events() {
      const registrations = readManagerEvents(root).flatMap(({ event }) => event.kind === 'registered' ? [{ goalId: event.goalId }] : []);
      for (const name of await readdir(join(directory, 'daemon-events'))) {
        if (!name.endsWith('.json')) continue;
        const saved = EventRecordSchema.parse(JSON.parse(await readFile(join(directory, 'daemon-events', name), 'utf8')) as unknown);
        if (saved.event.event.kind === 'goal_registered') registrations.push({ goalId: saved.event.event.goalId });
      }
      return registrations;
    },
    async receive(event: SlackEvent) { await client.start.mock.calls.at(-1)![0](event); await settled(); },
    async restart() {
      await settled();
      await daemon.close();
      cleanups.splice(cleanups.indexOf(daemon.close), 1);
      await resume();
      await settled();
    },
    async stopWithUnsettledTurn() {
      await expect(daemon.close()).rejects.toMatchObject({
        errors: [{ errors: [{ message: 'Unsettled turns remain at shutdown' }] }],
      });
      cleanups.splice(cleanups.indexOf(daemon.close), 1);
    },
    async notices() {
      const values = [];
      for await (const value of new DaemonNotifications(directory).iterate()) values.push(value);
      return values;
    },
    async snapshot() {
      const read = await daemon.input.snapshot(opened.attachmentId);
      const items = [];
      try { for await (const item of read.items) items.push(item); read.complete(); }
      finally { read.cancel(); }
      return items;
    },
  };
}

type Proposal = { proposalId: string; revision: number; managerId: string; repositoryDirectory: string; summary: typeof summary };
type Fixture = Awaited<ReturnType<typeof fixture>>;

it('saves a batch requested from a Slack message and posts a separate approval for each new proposal', async () => {
  const f = await fixture();
  const previous = await propose(f, '既存の登録案');
  const postedBefore = new Set(f.posts.keys());
  const comment = 'おすすめを1 Issueにつき1案';
  const request = `make-goals ${comment}`;
  const summaries = [1, 2].map((number) => ({
    ...summary, objective: `Issue #${number}: https://github.com/example/blog/issues/${number}`,
    managerId: f.managerId, repositoryDirectory: f.repository,
  }));
  f.execute.mockClear();
  f.execute.mockImplementationOnce(async (input) => {
    expect(input.directorProposalBatch).toBe(true);
    expect(humanTurnText(input.prompt)).toContain(comment);
    return { message: '登録案を確認してください', summary: null, proposalAction: { kind: 'create_batch', summaries },
      sessionId: undefined, assignment: undefined };
  });

  await f.receive(messageEvent(request));

  expect(f.execute).toHaveBeenCalledOnce();
  const [retained, ...created] = await proposals(f);
  expect(retained).toEqual(previous);
  expect(created.map(({ summary: { objective }, revision }) => ({ objective, revision })))
    .toEqual(summaries.map(({ objective }) => ({ objective, revision: 1 })));
  expect(new Set(created.map(({ proposalId }) => proposalId)).size).toBe(2);
  const posts = proposalPosts(f).filter(([ts]) => !postedBefore.has(ts));
  const approvals = posts.map(([, post]) => buttons(post.blocks).filter((button) => button.action_id === SLACK_GOAL_APPROVE)
    .map((button) => JSON.parse(button.value!)));
  expect(approvals).toEqual(created.map(({ proposalId, revision }) => [{ conversationId: id, proposalId, revision }]));
  expect(await f.goals()).toEqual({ goals: [], errors: [] });
});

it('renders saved Slack proposal operations in Web history and redacts credentials in comments', async () => {
  const f = await fixture();
  f.execute.mockResolvedValue({ message: '作成内容を確認しました', summary: null, proposalAction: null,
    sessionId: undefined, assignment: undefined });
  const comment = '音声入力の件 token=fixture-value';
  await f.receive(messageEvent('make-goal'));
  await f.receive(messageEvent(`make-goals ${comment}`));

  const turns = await new FileEventStore(f.directory).readTurns(id);
  expect(turns.map(({ goalProposalRequest }) => goalProposalRequest)).toEqual([{ mode: 'single' }, { mode: 'batch', comment }]);
  await f.restart();
  const items = await f.snapshot();
  const state = items.find((item) => item.kind === 'state');
  if (state === undefined) throw new Error('Director snapshot is missing conversation state');
  const snapshot = { connection: 'connected', readStatus: 'complete', state: state.state,
    items: items.filter((item) => item.kind !== 'state' && item.kind !== 'remove'), error: null } as const;
  const redacted = '音声入力の件 token=[REDACTED]';
  const history = conversationPage(snapshot, undefined, [], undefined);
  expect(history.messages.filter(({ role }) => role === 'user')).toEqual([
    expect.objectContaining({ id: turns[0]!.operationId, text: '', goalProposalRequest: { mode: 'single' } }),
    expect.objectContaining({ id: turns[1]!.operationId, text: '', goalProposalRequest: { mode: 'batch', comment: redacted } }),
  ]);
  expect(conversationLog(snapshot).events.filter(({ type }) => type === '操作')).toEqual([
    { type: '操作', message: '', goalProposalMode: 'single' },
    { type: '操作', message: redacted, goalProposalMode: 'batch' },
  ]);
  expect(f.execute).toHaveBeenCalledTimes(2);
});

it.each(['uncertain', 'deferred'] as const)(
  'replays a later proposal past a saved %s proposal and does not duplicate it on another restart', async (state) => {
    const f = await fixture();
    const a = await propose(f, 'A'.repeat(30000));
    const b = await propose(f, '案 B');
    const pending = await proposals(f);
    const first = buildSlackGoalProposal(id, a, 'ja', getLabel('director.dismissProposal', 'ja'));
    const second = buildSlackGoalProposal(id, b, 'ja', getLabel('director.dismissProposal', 'ja'));
    expect(first.length).toBeGreaterThan(1);
    const notice = { id: `proposal-${randomUUID()}`, conversationId: id, message: '承認待ちの登録案です',
      proposalEvent: { proposals: pending } };
    await new DaemonNotifications(f.directory).save(notice, new AbortController().signal);
    const deliveries = new ProposalDeliveries(f.directory);
    const firstKey = JSON.stringify([notice.id, 'C0DIR', 0]);
    const secondKey = JSON.stringify([notice.id, first.length]);
    expect((await deliveries.begin(firstKey, JSON.stringify(first[0]), 'C0DIR')).state).toBe('started');
    const retryAt = Date.now() + 3_600_000;
    if (state === 'deferred') await deliveries.reject(firstKey, { retryAt });
    const original = structuredClone(f.posts);
    const notices = await f.notices();
    const attempts = f.client.postMessage.mock.calls.length;

    await f.restart();

    const posted = [...f.posts.entries()].filter(([ts]) => !original.has(ts));
    expect(posted.map(([, post]) => post)).toEqual(second);
    expect(f.client.postMessage.mock.calls.slice(attempts)).toEqual(second.map((message) => ['C0DIR', message.text, message.blocks]));
    expect(buttons(posted[0]![1].blocks).map((button) => JSON.parse(button.value!)))
      .toEqual([SLACK_GOAL_APPROVE, SLACK_GOAL_VERIFY_QUINT, SLACK_GOAL_DISMISS].map(() => ({ conversationId: id, proposalId: b.proposalId, revision: b.revision })));
    expect((await new ProposalDeliveries(f.directory).begin(firstKey, JSON.stringify(first[0]), 'C0DIR')).state).toBe(state);
    expect((await new ProposalDeliveries(f.directory).begin(secondKey, JSON.stringify(second[0]), 'C0DIR')).state).toBe('completed');
    const records = await Promise.all((await readdir(join(f.directory, 'proposal-deliveries')))
      .filter((name) => name.endsWith('.json')).map(async (name) =>
        JSON.parse(await readFile(join(f.directory, 'proposal-deliveries', name), 'utf8')) as { key: string; state: string; retryAt?: number }));
    const noticeRecords = records.filter((record) => (JSON.parse(record.key) as unknown[])[0] === notice.id);
    expect(noticeRecords).toHaveLength(2);
    expect(noticeRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: firstKey, state: state === 'uncertain' ? 'sending' : 'rejected',
        ...(state === 'deferred' ? { retryAt } : {}) }),
      expect.objectContaining({ key: secondKey, state: 'completed' }),
    ]));
    const accepted = structuredClone(f.posts);
    await f.restart();
    expect(f.client.postMessage).toHaveBeenCalledTimes(attempts + second.length);
    expect(f.posts).toEqual(accepted);
    for (const [ts, post] of original) expect(f.posts.get(ts)).toEqual(post);
    expect(await proposals(f)).toEqual(pending);
    expect(await f.notices()).toEqual(notices);
    expect(f.client.updateMessage).not.toHaveBeenCalled();
  });

it('retries a structured ekm_access_denied SDK response after restart and never duplicates the accepted proposal', async () => {
  const api = vi.spyOn(WebClient.prototype, 'apiCall');
  const adapter = slackClient.createSlackClient({ appToken: 'xapp-test', botToken: 'xoxb-test' });
  cleanups.push(() => adapter.close());
  const f = await fixture();
  const acceptPost = f.client.postMessage.getMockImplementation()!;
  api.mockRejectedValueOnce(new WebAPIPlatformError({ ok: false, error: 'ekm_access_denied' }));
  api.mockImplementation(async (method, options) => {
    if (method !== 'chat.postMessage' || options === undefined || typeof options.channel !== 'string'
      || typeof options.text !== 'string' || !Array.isArray(options.blocks)) throw new Error('Unexpected Slack API call');
    const result = await acceptPost(options.channel, options.text, options.blocks as KnownBlock[]);
    if (result.kind !== 'delivered') throw new Error('Expected Slack to accept the retried post');
    return { ok: true, ts: result.parentTs };
  });
  f.client.postMessage.mockImplementation((...args) => adapter.postMessage(...args));
  await propose(f, 'Retry the denied proposal');
  const pending = await proposals(f);
  expect(f.posts.size).toBe(0);
  expect(api).toHaveBeenCalledOnce();
  const originalPost = buildSlackGoalProposal(id, pending[0]!, 'ja', getLabel('director.dismissProposal', 'ja'))[0]!;
  const savedDeliveries = await readdir(join(f.directory, 'proposal-deliveries'));
  const deliveryPath = join(f.directory, 'proposal-deliveries', savedDeliveries.find((name) => name.endsWith('.json'))!);
  const rejected = JSON.parse(await readFile(deliveryPath, 'utf8'));
  expect(rejected.state).toBe('rejected');
  await writeFile(join(f.directory, 'config.yaml'), 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\ndirector:\n  slack:\n    channel_id: C1\n    allowed_user_ids: [U_ALLOWED]\n');
  await f.restart();
  expect(api).toHaveBeenCalledTimes(2);
  expect(api.mock.calls[1]![1]).toMatchObject({ channel: 'C0DIR', text: originalPost.text, blocks: originalPost.blocks });
  expect(f.posts.size).toBe(1);
  const post = [...f.posts.values()][0]!;
  expect(post.text).toContain(pending[0]!.summary.objective);
  expect(buttons(post.blocks).filter((button) => button.action_id === SLACK_GOAL_APPROVE)
    .map((button) => JSON.parse(button.value!))).toEqual([{ conversationId: id, proposalId: pending[0]!.proposalId, revision: pending[0]!.revision }]);
  expect(JSON.parse(await readFile(deliveryPath, 'utf8'))).toEqual({ ...rejected, state: 'completed', timestamp: expect.any(String) });
  const accepted = structuredClone(f.posts);
  await f.restart();
  expect(api).toHaveBeenCalledTimes(2);
  expect(f.posts).toEqual(accepted);
  expect(await proposals(f)).toEqual(pending);
  expect((await f.notices()).filter((notice) => notice.proposalEvent !== undefined)).toHaveLength(1);
});

it('does not replay a completed proposal event to a new channel after the proposal is withdrawn', async () => {
  const f = await fixture();
  const pending = await propose(f, 'Withdrawn before channel change');
  await f.submit({ kind: 'dismiss_summary', proposalId: pending.proposalId, revision: pending.revision, conversationId: id });
  await f.settled();
  const callsBeforeRestart = f.client.postMessage.mock.calls.length;
  expect(callsBeforeRestart).toBeGreaterThan(0);
  await writeFile(join(f.directory, 'config.yaml'), 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\ndirector:\n  slack:\n    channel_id: C1\n    allowed_user_ids: [U_ALLOWED]\n');

  await f.restart();

  expect(f.client.postMessage).toHaveBeenCalledTimes(callsBeforeRestart);
  expect(f.client.postMessage.mock.calls.slice(callsBeforeRestart)).toEqual([]);
  expect(await proposals(f)).toEqual([]);
});

it('recognizes completed legacy channel-scoped records when the configured channel changes', async () => {
  const f = await fixture();
  const pending = await propose(f, 'Proposal with a legacy delivery key');
  const notice = { id: `legacy-${randomUUID()}`, conversationId: id, message: 'Saved proposal', proposalEvent: { proposals: [pending] } };
  await new DaemonNotifications(f.directory).save(notice, new AbortController().signal);
  const message = buildSlackGoalProposal(id, pending, 'ja', getLabel('director.dismissProposal', 'ja'))[0]!;
  const deliveries = new ProposalDeliveries(f.directory);
  const legacyKey = JSON.stringify([notice.id, 'C0DIR', 0]);
  const attempt = await deliveries.begin(legacyKey, JSON.stringify(message), 'C0DIR');
  expect(attempt.state).toBe('started');
  if (attempt.state !== 'started') throw new Error('Expected a new legacy delivery');
  await deliveries.complete(attempt.key, 'posted-legacy');
  const callsBeforeRestart = f.client.postMessage.mock.calls.length;
  await writeFile(join(f.directory, 'config.yaml'), 'provider: mock\nlanguage: en\nmanager:\n  auto_run: false\ndirector:\n  slack:\n    channel_id: C1\n    allowed_user_ids: [U_ALLOWED]\n');

  await f.restart();

  expect(f.client.postMessage).toHaveBeenCalledTimes(callsBeforeRestart);
});

it('continues daemon startup when one saved proposal delivery cannot be read', async () => {
  const f = await fixture();
  await propose(f, 'Proposal with corrupt delivery record');
  const notice = (await f.notices()).find((value) => value.proposalEvent !== undefined)!;
  const key = JSON.stringify([notice.id, 0]);
  const file = join(f.directory, 'proposal-deliveries', `${createHash('sha256').update(key).digest('hex')}.json`);
  await writeFile(file, '{invalid');

  await expect(f.restart()).resolves.toBeUndefined();
});

it.each([false, true])('does not retry a saved sending proposal after restart (accepted=%s)', async (accepted) => {
  const f = await fixture();
  const pending = await propose(f, 'Proposal to test interrupted delivery');
  const notice = { id: `proposal-${randomUUID()}`, conversationId: id, message: '承認待ちの登録案です',
    proposalEvent: { proposals: [pending] } };
  await new DaemonNotifications(f.directory).save(notice, new AbortController().signal);
  const fragment = buildSlackGoalProposal(id, pending, 'ja', getLabel('director.dismissProposal', 'ja'))[0]!;
  const deliveries = new ProposalDeliveries(f.directory);
  const before = { requests: f.client.postMessage.mock.calls.length, accepted: f.posts.size };
  expect((await deliveries.begin(JSON.stringify([notice.id, 0]), JSON.stringify(fragment), 'C0DIR')).state).toBe('started');
  if (accepted) await f.client.postMessage('C0DIR', fragment.text, fragment.blocks);
  const stopped = { requests: f.client.postMessage.mock.calls.length, accepted: f.posts.size };
  expect(stopped.requests - before.requests).toBe(accepted ? 1 : 0);
  expect(stopped.accepted - before.accepted).toBe(accepted ? 1 : 0);

  await f.restart();

  expect(f.client.postMessage).toHaveBeenCalledTimes(stopped.requests);
  expect(f.posts.size).toBe(stopped.accepted);
  expect((await f.notices()).filter(({ id }) => id === notice.id)).toHaveLength(1);
});

it.each([true, false])('replays only definitely rejected proposal posts after restart (rejected=%s)', async (rejected) => {
  const f = await fixture();
  f.client.postMessage.mockResolvedValueOnce({ kind: 'unavailable', reason: 'Slack inquiry unavailable',
    ...(rejected ? { rejection: {} } : {}) });
  await propose(f, 'Retry original proposal');
  const pending = await proposals(f);
  expect(pending).toHaveLength(1);
  expect([...f.posts.values()].filter((post) => buttons(post.blocks).some((button) => button.action_id === SLACK_GOAL_APPROVE))).toHaveLength(0);
  await f.restart();
  const posts = [...f.posts.values()].filter((post) => buttons(post.blocks).some((button) => button.action_id === SLACK_GOAL_APPROVE));
  expect(posts).toHaveLength(rejected ? 1 : 0);
  if (rejected) {
    expect(posts[0]!.text).toContain(pending[0]!.summary.objective);
    expect(buttons(posts[0]!.blocks).filter((button) => button.action_id === SLACK_GOAL_APPROVE)
      .map((button) => JSON.parse(button.value!))).toEqual([{ conversationId: id, proposalId: pending[0]!.proposalId, revision: pending[0]!.revision }]);
  }
  const attempts = f.client.postMessage.mock.calls.length;
  await f.restart();
  expect(f.client.postMessage).toHaveBeenCalledTimes(attempts);
  expect(await proposals(f)).toEqual(pending);
  const notices = await f.notices();
  expect(notices.filter((notice) => notice.proposalEvent !== undefined)).toHaveLength(1);
  expect(f.outputs.filter((output) => output.kind === 'notice' && output.id === notices[0]!.id)).toHaveLength(1);
});

async function proposals(f: Fixture): Promise<Proposal[]> {
  const state: unknown = await f.state();
  expect(state).toHaveProperty('proposals', expect.any(Array));
  return (state as { proposals: Proposal[] }).proposals;
}
function submitProposal(f: Fixture, objective: string) {
  f.execute.mockImplementationOnce(async () => ({ proposalAction: { kind: 'create' }, message: '登録案を確認してください',
    summary: { ...summary, objective, managerId: f.managerId, repositoryDirectory: f.repository }, sessionId: undefined, assignment: undefined }));
  return f.submit(makeGoalRequest('ja', 'director'));
}
async function propose(f: Fixture, objective: string) {
  expect(await submitProposal(f, objective)).toMatchObject({ kind: 'accepted' });
  await f.settled();
  const created = (await proposals(f)).find((value) => value.summary.objective === objective);
  expect(created).toMatchObject({ proposalId: expect.any(String), revision: 1 });
  return created!;
}
function proposalPosts(f: Fixture) {
  return [...f.posts.entries()].filter(([, post]) => buttons(post.blocks).length > 0);
}
function actionEvent(actionId: string | undefined, value: string | undefined, userId = 'U_ALLOWED', parentTs = 'posted'): SlackEvent {
  if (actionId === undefined || value === undefined) throw new Error('Expected an emitted proposal button');
  return { type: 'interactive', body: { type: 'block_actions', team: { id: 'T1' }, channel: { id: 'C0DIR' }, user: { id: userId },
    container: { type: 'message', channel_id: 'C0DIR', message_ts: parentTs }, message: { ts: parentTs },
    actions: [{ type: 'button', action_id: actionId, value }] } };
}
function messageEvent(text = 'make-goal'): SlackEvent {
  return { type: 'events_api', body: { team_id: 'T1', event: {
    type: 'message', channel: 'C0DIR', user: 'U_ALLOWED', ts: `1700000000.${process.hrtime.bigint()}`, text,
  } } };
}
function command(kind: 'approve_summary' | 'dismiss_summary' | 'verify_summary_quint', proposal: Proposal) {
  return { kind, conversationId: id, proposalId: proposal.proposalId, revision: proposal.revision };
}
async function click(f: Fixture, proposal: Proposal, action = SLACK_GOAL_APPROVE,
  { userId = 'U_ALLOWED', createIssue = false }: { userId?: string; createIssue?: boolean } = {}) {
  const post = proposalPosts(f).find(([, post]) => buttons(post.blocks).some((button) => {
    const value = JSON.parse(button.value!) as { proposalId: string; revision: number };
    return value.proposalId === proposal.proposalId && value.revision === proposal.revision;
  }));
  expect(post).toBeDefined();
  const button = buttons(post![1].blocks).find((button) => button.action_id === action)!;
  const priorReplies = f.client.postThreadMessage.mock.calls.length;
  await f.receive(actionEvent(button.action_id, button.value, userId, post![0]));
  if (action !== SLACK_GOAL_APPROVE) return;
  const choice = f.client.postThreadMessage.mock.calls.slice(priorReplies).flatMap(([, , blocks]) => buttons(blocks ?? []))
    .find((candidate) => candidate.text.text === (createIssue ? '作る' : '作らない'));
  if (choice !== undefined) await f.receive(actionEvent(choice.action_id, choice.value, userId, post![0]));
}

it.each([SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS])('handles a goal revision through its emitted Slack %s button', async (action) => {
  const f = await fixture();
  const original = goalRecord();
  await new GoalStore(f.repository).create(original);
  f.execute.mockImplementationOnce(async () => ({ message: '合意の変更を確認してください',
    proposalAction: { kind: 'create_revision', goalId: original.id, reason: '対象読者を変更する' },
    summary: { objective: '新しい読者向けの記事一覧', outOfScope: ['編集機能'], acceptanceCriteria: ['公開記事のみ表示する'],
      constraints: [], managerId: f.managerId, repositoryDirectory: f.repository }, sessionId: undefined, assignment: undefined }));
  await f.submit(makeGoalRequest('ja', 'director'));
  await f.settled();
  const pending = (await proposals(f))[0]!;
  expect(pending).toMatchObject({ proposalId: expect.any(String), revision: 1 });
  const text = proposalPosts(f).map(([, post]) => post.text).join('\n');
  for (const content of [original.id, original.objective, '新しい読者向けの記事一覧', '対象読者を変更する']) expect(text).toContain(content);
  await click(f, pending, action, { userId: 'U_STRANGER' });
  expect(await new GoalStore(f.repository).get(original.id)).toEqual(original);
  await click(f, pending, action);
  const saved = await new GoalStore(f.repository).get(original.id);
  expect(saved).toMatchObject(action === SLACK_GOAL_APPROVE
    ? { id: original.id, objective: '新しい読者向けの記事一覧', acceptanceCriteriaVersion: 2,
      definitionHistory: [{ previous: expect.objectContaining({ objective: original.objective }), reason: '対象読者を変更する' }] }
    : original);
  expect(await proposals(f)).toEqual([]);
  await f.restart();
  await click(f, pending, action);
  expect(await new GoalStore(f.repository).get(original.id)).toEqual(saved);
});
async function revise(f: Fixture, proposal: Proposal) {
  f.execute.mockImplementationOnce(async () => ({ message: '登録案を更新しました', proposalAction: {
    kind: 'revise', proposalId: proposal.proposalId, revision: proposal.revision,
  }, summary: { ...summary, objective: '改訂した案 A', managerId: f.managerId, repositoryDirectory: f.repository },
  sessionId: undefined, assignment: undefined }));
  await f.submit(makeGoalRequest('ja', 'director'));
  await f.settled();
}
async function redisplay(f: Fixture) {
  f.execute.mockImplementationOnce(async () => ({ message: '承認待ちの登録案です', summary: null,
    proposalAction: { kind: 'redisplay' }, sessionId: undefined, assignment: undefined }));
  await f.receive(messageEvent('登録案出して'));
}

it('posts each new and revised proposal separately without modifying any previous Slack post', async () => {
  const f = await fixture();
  const a = await propose(f, '案 A');
  const original = structuredClone(f.posts);
  const b = await propose(f, '案 B');
  await revise(f, a);
  expect(await proposals(f)).toHaveLength(2);
  expect(await proposals(f)).toEqual(expect.arrayContaining([
    expect.objectContaining({ proposalId: a.proposalId, revision: 2 }), b,
  ]));
  const posted = proposalPosts(f);
  expect(posted).toHaveLength(3);
  for (const [ts, post] of original) expect(f.posts.get(ts)).toEqual(post);
  expect(f.client.updateMessage).not.toHaveBeenCalled();
  expect(posted.map(([, post]) => JSON.parse(buttons(post.blocks)[0]!.value!))).toEqual([
    { conversationId: id, proposalId: a.proposalId, revision: 1 },
    { conversationId: id, proposalId: b.proposalId, revision: 1 },
    { conversationId: id, proposalId: a.proposalId, revision: 2 },
  ]);
  expect(await f.goals()).toEqual({ goals: [], errors: [] });
});

it.each([SLACK_GOAL_APPROVE, SLACK_GOAL_VERIFY_QUINT, SLACK_GOAL_DISMISS])('rejects an old Slack %s after revision while another revision-one proposal stays usable', async (action) => {
  const f = await fixture();
  const a = await propose(f, '案 A');
  const b = await propose(f, '案 B');
  await revise(f, a);
  const current = await proposals(f);
  await click(f, a, action);
  expect(await proposals(f)).toEqual(current);
  expect((await new FileEventStore(f.directory).readDirectorDelegations(0, 10, f.managerId, new AbortController().signal)).totalCount).toBe(0);
  expect(f.client.postThreadMessage.mock.calls.at(-1)![1]).toMatch(/新しい|新版|更新|版/);
  await click(f, b, SLACK_GOAL_DISMISS);
  expect(await proposals(f)).toEqual([expect.objectContaining({ proposalId: a.proposalId, revision: 2 })]);
});

it.each(['slack', 'tui'] as const)('verifies only the selected same-revision Director proposal via %s and hands off each approved specification', async (port) => {
  const specifications = { quint: 'module Export { action init = true }', quintTrace: 'verified trace' };
  const verify = vi.spyOn(proposalVerification, 'verifyQuintProposal').mockResolvedValue({
    kind: 'passed', message: 'Quint model verified', verified: specifications,
  });
  const f = await fixture('goal');
  execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:owner/director.git'], { cwd: f.repository, stdio: 'pipe' });
  const issue = { number: 42, url: 'https://github.com/owner/director/issues/42' };
  const createIssue = vi.fn().mockResolvedValue(issue);
  vi.spyOn(GitHubProvider.prototype, 'prepareTrackingIssue').mockResolvedValue({ create: createIssue });
  const a = await propose(f, '案 A');
  const b = await propose(f, '案 B');
  if (port === 'slack') await click(f, b, SLACK_GOAL_VERIFY_QUINT);
  else {
    expect(await f.submit(command('verify_summary_quint', b))).toMatchObject({ kind: 'accepted' });
    await f.settled();
  }
  const updated = { ...b, revision: 2, summary: { ...b.summary, specifications } };
  expect(await proposals(f)).toEqual([a, updated]);
  expect(verify).toHaveBeenCalledExactlyOnceWith(b, {
    cwd: f.directory, language: 'ja', signal: expect.any(AbortSignal), repair: port === 'tui', overrides: undefined,
  });
  const verification = f.results.find(({ event }) => event.event.kind === 'human_command' && event.event.command.kind === 'verify_summary_quint');
  expect(verification).toBeDefined();
  expect((await f.notices()).find(notice => notice.id === `proposal-${verification!.operationId}`)?.proposalEvent?.proposals).toEqual([updated]);
  const deliveries = proposalPosts(f);
  expect(deliveries).toHaveLength(3);
  expect(buttons(deliveries[2]![1].blocks).map(button => [button.action_id, JSON.parse(button.value!)])).toEqual(
    [SLACK_GOAL_APPROVE, SLACK_GOAL_VERIFY_QUINT, SLACK_GOAL_DISMISS].map(action => [action,
      { conversationId: id, proposalId: b.proposalId, revision: 2 }]));
  await f.restart();
  expect(proposalPosts(f)).toEqual(deliveries);

  await click(f, a);
  expect(await proposals(f)).toEqual([updated]);
  const first = (await f.goals()).goals;
  expect(first).toHaveLength(1);
  expect(first[0]).toMatchObject({ objective: a.summary.objective });
  expect(first[0]?.specifications).toBeUndefined();
  expect(createIssue).not.toHaveBeenCalled();

  await click(f, updated, SLACK_GOAL_APPROVE, { createIssue: true });
  expect(await proposals(f)).toEqual([]);
  expect((await f.goals()).goals).toEqual(expect.arrayContaining([
    expect.objectContaining({ objective: b.summary.objective, specifications, trackingIssue: issue }),
  ]));
  expect(createIssue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: expect.stringContaining(`${b.proposalId}@${updated.revision}`) }));
});

it('removes only the TUI-approved proposal and keeps another same-revision Slack button usable', async () => {
  const f = await fixture();
  const a = await propose(f, '案 A');
  const b = await propose(f, '案 B');
  expect(await f.submit(command('approve_summary', a))).toMatchObject({ kind: 'accepted' });
  await f.settled();
  expect(await proposals(f)).toEqual([b]);
  await click(f, a);
  expect(await proposals(f)).toEqual([b]);
  expect(f.client.postThreadMessage.mock.calls.at(-1)![1]).toContain('受け渡し済み');
  await click(f, b);
  expect(await proposals(f)).toEqual([]);
  const saved = await new FileEventStore(f.directory).readDirectorDelegations(0, 10, f.managerId, new AbortController().signal);
  expect(saved.totalCount).toBe(2);
  expect(new Set(saved.entries.map((entry) => entry.operationId)).size).toBe(2);
  const originals = await Promise.all(saved.entries.map((entry) =>
    new FileEventStore(f.directory).readDirectorDelegationEvent(entry.operationId, new AbortController().signal)));
  expect(originals).toEqual(expect.arrayContaining([a, b].map((proposal) => expect.objectContaining({
    event: expect.objectContaining({ origin: 'human', registration: expect.objectContaining({ proposalId: proposal.proposalId, revision: 1 }) }),
  }))));
  expect(await f.events()).toEqual([]);
});

it('redisplays all pending proposals as a new durable event on every separate request', async () => {
  const f = await fixture();
  const a = await propose(f, '案 A');
  let expected = [a];
  for (const request of [0, 1, 2]) {
    if (request === 1) expected = [a, await propose(f, '案 B')];
    const before = structuredClone(f.posts);
    const initialNotices = await f.notices();
    await redisplay(f);
    expect(await proposals(f)).toEqual(expected);
    const posted = proposalPosts(f).filter(([ts]) => !before.has(ts));
    expect(posted).toHaveLength(expected.length);
    for (const proposal of expected) {
      const matches = posted.filter(([, post]) => buttons(post.blocks).some((button) => {
        const value = JSON.parse(button.value!) as { conversationId: string; proposalId: string; revision: number };
        return button.action_id === SLACK_GOAL_APPROVE && value.proposalId === proposal.proposalId;
      }));
      expect(matches).toHaveLength(1);
      const post = matches[0]![1];
      const approve = buttons(post.blocks).find((button) => button.action_id === SLACK_GOAL_APPROVE)!;
      expect(JSON.parse(approve.value!)).toEqual({ conversationId: id, proposalId: proposal.proposalId, revision: proposal.revision });
      expect(post.text).toContain(proposal.summary.objective);
    }
    const notices = await f.notices();
    expect(notices).toHaveLength(initialNotices.length + 1);
    const redisplayed = notices.filter((notice) => !initialNotices.some((old) => old.id === notice.id));
    expect(redisplayed).toHaveLength(1);
    expect(new Set(notices.map((notice) => notice.id)).size).toBe(notices.length);
    const snapshot = await f.snapshot();
    for (const notice of redisplayed) {
      expect(f.outputs.filter((output) => output.kind === 'notice' && output.id === notice.id))
        .toEqual([expect.objectContaining({ message: notice.message })]);
      const displayed = snapshot.filter((item) => item.kind === 'display_event' && item.event.id === notice.id);
      expect(displayed).toEqual([expect.objectContaining({ event: expect.objectContaining({ id: notice.id, message: notice.message }) })]);
      for (const proposal of expected) {
        for (const text of [proposal.proposalId, `v${proposal.revision}`, proposal.summary.objective]) {
          expect(notice.message).toContain(text);
          const item = displayed[0]!;
          if (item.kind !== 'display_event') throw new Error('Expected display event');
          expect(item.event.message).toContain(text);
        }
      }
    }
    for (const [ts, post] of before) expect(f.posts.get(ts)).toEqual(post);
  }
  expect(f.client.updateMessage).not.toHaveBeenCalled();
});

it('does not redisplay proposals from quoted action examples when the structured action is null', async () => {
  const f = await fixture();
  const a = await propose(f, '案 A');
  const before = structuredClone(proposalPosts(f));
  const notices = await f.notices();
  f.execute.mockImplementationOnce(async () => ({ message: '> {"kind":"redisplay"}\n```json\n{"kind":"redisplay"}\n```',
    summary: null, proposalAction: null, sessionId: undefined, assignment: undefined }));
  await f.receive(messageEvent('操作例を説明して'));
  expect(await proposals(f)).toEqual([a]);
  expect(proposalPosts(f)).toEqual(before);
  expect(await f.notices()).toEqual(notices);
});

it('settles a restored proposal turn after restart without repeating an accepted Slack post', async () => {
  const f = await fixture();
  const markSettled = FileEventStore.prototype.markSettled;
  const failure = new Error('Injected failure settling the posted Director proposal');
  const settlement = vi.spyOn(FileEventStore.prototype, 'markSettled').mockImplementation(async function (this: FileEventStore, eventId, result) {
    if (result.conversationId === id && result.event.event.kind === 'human_command'
      && result.outcome.kind === 'completed' && result.outcome.proposalEvent !== undefined) throw failure;
    await markSettled.call(this, eventId, result);
  });

  const receipt = await submitProposal(f, '案 A');
  if (receipt.kind !== 'accepted') throw new Error(`Expected the proposal turn to be accepted, got ${receipt.kind}`);
  const { eventId, operationId, acceptedSequence } = receipt;
  await f.drain();
  expect(settlement).toHaveBeenCalledWith(eventId, expect.objectContaining({ operationId }));
  expect(f.errors).toContain(`Daemon settle failed: ${failure.message}`);
  const pendingProposals = await proposals(f);
  expect(pendingProposals).toMatchObject([{ proposalId: expect.any(String), revision: 1, summary: { objective: '案 A' } }]);
  const saved = await f.notices();
  expect(saved).toMatchObject([{ conversationId: id, turnOperationId: operationId, proposalEvent: { proposals: pendingProposals } }]);
  expect(f.client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.any(String), expect.any(Array));
  expect(f.posts.size).toBe(1);
  expect(proposalPosts(f)).toHaveLength(1);
  const acceptedPosts = structuredClone(f.posts);
  const attempts = f.client.postMessage.mock.calls.length;

  await f.stopWithUnsettledTurn();
  const store = new FileEventStore(f.directory);
  const pending = [];
  for await (const record of (await store.restore()).pending) pending.push(record);
  expect(pending).toMatchObject([{ state: 'settling', event: { eventId, operationId }, result: { operationId } }]);
  const [record] = pending;
  if (record?.state !== 'settling' || record.result.outcome.kind !== 'completed') throw new Error('Expected a saved proposal result');
  settlement.mockRestore();

  const deliverTurnBatch = vi.spyOn(DaemonNotifications.prototype, 'deliverTurnBatch');
  await f.resume();
  await f.drain();

  expect(deliverTurnBatch).toHaveBeenCalledWith(operationId, saved, expect.any(Function));
  expect(await store.readTurns(id)).toEqual([{
    operationId, acceptedSequence, pending: false, goalProposalRequest: { mode: 'single' }, outcome: record.result.outcome,
  }]);
  expect(f.execute).toHaveBeenCalledOnce();
  expect(await proposals(f)).toEqual(pendingProposals);
  expect(await f.notices()).toEqual(saved);
  expect(f.client.postMessage.mock.calls.slice(attempts)).toEqual([]);
  expect(f.posts).toEqual(acceptedPosts);
  expect(f.client.updateMessage).not.toHaveBeenCalled();
});

it('does not reuse a registered Slack post for a new proposal before or after daemon restart', async () => {
  const f = await fixture();
  const a = await propose(f, '案 A');
  await click(f, a);
  expect(await proposals(f)).toEqual([]);
  const oldPosts = structuredClone(f.posts);
  await propose(f, '案 B');
  await f.restart();
  await propose(f, '案 C');
  for (const [ts, post] of oldPosts) expect(f.posts.get(ts)).toEqual(post);
  expect(proposalPosts(f)).toHaveLength(3);
  expect(f.client.updateMessage).not.toHaveBeenCalled();
});

it('does not create another handoff or goal from an old approved button after restart', async () => {
  const f = await fixture('goal');
  const a = await propose(f, '案 A');
  const b = await propose(f, '案 B');
  await click(f, a);
  const goals = await f.goals();
  expect(goals.errors).toEqual([]);
  expect(goals.goals).toHaveLength(1);
  expect(goals.goals[0]).toMatchObject({ directorProposal: { conversationId: id, proposalId: a.proposalId, revision: 1 } });
  const events = await f.events();
  expect(events).toHaveLength(1);
  const history = await new FileEventStore(f.directory).readDirectorDelegations(0, 10, f.managerId, new AbortController().signal);
  expect(history.totalCount).toBe(1);
  await f.restart();
  await click(f, a);
  expect(await f.goals()).toEqual(goals);
  expect(await f.events()).toEqual(events);
  expect(await proposals(f)).toEqual([b]);
  expect((await new FileEventStore(f.directory).readDirectorDelegations(0, 10, f.managerId, new AbortController().signal)).totalCount).toBe(1);
});

it('keeps a returned proposal terminal across restart without removing another pending proposal', async () => {
  const f = await fixture('return');
  const a = await propose(f, '案 A');
  const b = await propose(f, '案 B');
  await click(f, a);
  const events = new FileEventStore(f.directory);
  const history = await events.readDirectorDelegations(0, 10, f.managerId, new AbortController().signal);
  expect(history.totalCount).toBe(1);
  const operationId = history.entries[0]!.operationId;
  expect(await events.readDirectorRegistration(operationId, new AbortController().signal)).toMatchObject({ state: 'returned' });
  await f.restart();
  await click(f, a);
  expect(await proposals(f)).toEqual([b]);
  expect((await events.readDirectorDelegations(0, 10, f.managerId, new AbortController().signal)).totalCount).toBe(1);
  expect(await f.goals()).toEqual({ goals: [], errors: [] });
  expect(await f.events()).toEqual([]);
});

it('keeps unauthorized Slack actions from changing the saved proposal or starting a handoff', async () => {
  const f = await fixture();
  const a = await propose(f, '案 A');
  const before = await f.state();
  await click(f, a, SLACK_GOAL_APPROVE, { userId: 'U_STRANGER' });
  expect(await f.state()).toEqual(before);
  expect((await new FileEventStore(f.directory).readDirectorDelegations(0, 10, f.managerId, new AbortController().signal)).totalCount).toBe(0);
});

it('preserves a saved proposal and the TUI reply when Slack posting fails', async () => {
  const f = await fixture();
  f.client.postMessage.mockResolvedValueOnce({ kind: 'unavailable', reason: 'proposal-offline' });
  const a = await propose(f, '案 A');
  expect(await proposals(f)).toEqual([a]);
  expect(f.errors.some((message) => message.includes('proposal-offline'))).toBe(true);
  expect(f.outputs).toContainEqual(expect.objectContaining({ kind: 'result',
    result: { kind: 'reply', message: '登録案を確認してください' } }));
  expect(await f.goals()).toEqual({ goals: [], errors: [] });
});

it('reports an empty pending list without posting a registration button', async () => {
  const f = await fixture();
  f.execute.mockImplementationOnce(async () => ({ message: '承認待ちの案はありません', summary: null,
    proposalAction: { kind: 'redisplay' }, sessionId: undefined, assignment: undefined }));
  await f.receive(messageEvent('登録案出して'));
  expect(await proposals(f)).toEqual([]);
  expect(proposalPosts(f)).toEqual([]);
  expect(f.client.postMessage.mock.calls.some(([, text]) => text.includes('承認待ちの案はありません'))).toBe(true);
});
