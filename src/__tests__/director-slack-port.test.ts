import { beforeEach, expect, it, vi } from 'vitest';
import { createDirectorSlackConversationPort } from '../features/director/slackConversationPort.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationError } from '../features/manager/conversationErrors.js';
import type { ConversationDelivery, ConversationInput, SnapshotRead } from '../features/manager/conversationPort.js';
import type { SlackClient, SlackDeliveryResult } from '../infra/slack/client.js';
import { getLabel } from '../shared/i18n/index.js';
import type { PortOutput } from '../features/manager/conversationPort.js';
import type { SlackInquiryBinding } from '../infra/slack/inquiryBindings.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { SLACK_INQUIRY_ACTION } from '../features/manager/slackInquiryBlocks.js';
import { SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT } from '../features/manager/slackConversationPort.js';
import type { KnownBlock } from '@slack/types';
import { goalRecord } from './helpers/goal-fixtures.js';
import { buildSlackGoalProposal } from '../features/manager/slackGoalProposal.js';

const deliveryStates = vi.hoisted(() => new Map<string, { content: string; target: string; completed: boolean; rejected?: boolean; retryAt?: number }>());
const proposalBatches = vi.hoisted(() => new Map<string, { target: string; groups: string[][] }>());
const completeDelivery = vi.hoisted(() => vi.fn<() => Promise<void>>());
vi.mock('../infra/daemon/proposalDeliveries.js', () => ({
  ProposalDeliveries: class {
    async prepareEvent(eventId: string, target: string, groups: string[][]) {
      const saved = proposalBatches.get(eventId);
      if (saved !== undefined) return saved;
      const batch = { target, groups };
      proposalBatches.set(eventId, batch);
      return batch;
    }
    async begin(key: string, content: string, target: string) {
      const existing = deliveryStates.get(key);
      if (existing !== undefined) {
        if (existing.completed) return { state: 'completed' as const };
        if (!existing.rejected) return { state: 'uncertain' as const };
        if (existing.retryAt !== undefined && Date.now() < existing.retryAt) return { state: 'deferred' as const, retryAt: existing.retryAt };
        deliveryStates.set(key, { ...existing, rejected: false });
        return { state: 'started' as const, key, target: existing.target, content: existing.content };
      }
      deliveryStates.set(key, { content, target, completed: false });
      return { state: 'started' as const, key, target, content };
    }
    async complete(key: string) {
      await completeDelivery();
      const saved = deliveryStates.get(key);
      if (saved === undefined) throw new Error('Proposal delivery was not started');
      deliveryStates.set(key, { ...saved, completed: true });
    }
    async reject(key: string, rejection: { retryAt?: number }) {
      const saved = deliveryStates.get(key);
      if (saved === undefined) throw new Error('Proposal delivery was not started');
      deliveryStates.set(key, { ...saved, rejected: true, ...rejection });
    }
  },
}));
const inquiryBindings = vi.hoisted(() => new Map<string, SlackInquiryBinding>());
vi.mock('../infra/slack/inquiryBindings.js', async (original) => ({
  ...await original<typeof import('../infra/slack/inquiryBindings.js')>(),
  SlackInquiryBindings: class {
    async find(channelId: string, parentTs: string) { return inquiryBindings.get(JSON.stringify([channelId, parentTs])); }
    async question(channelId: string, target: SlackInquiryBinding['target'], questionId: string) {
      return [...inquiryBindings.values()].find((binding) => binding.channelId === channelId
        && binding.questionId === questionId && JSON.stringify(binding.target) === JSON.stringify(target));
    }
    async save(binding: SlackInquiryBinding) { inquiryBindings.set(JSON.stringify([binding.channelId, binding.parentTs]), binding); }
  },
}));

vi.mock('../shared/utils/debug.js', () => ({ createLogger: () => ({ error: vi.fn() }) }));
beforeEach(() => { vi.clearAllMocks(); completeDelivery.mockResolvedValue(undefined); inquiryBindings.clear(); deliveryStates.clear(); proposalBatches.clear(); });
const id = conversationId({ kind: 'daemon' });
const endpoint = { teamId: 'T1', channelId: 'C0DIR', userId: 'U0AAA', parentTs: '1700000000.000001' };
function fixture(language: 'ja' | 'en' = 'en') {
  const read: SnapshotRead = { transferId: 'read', conversationId: id, revision: 0, stateSequence: 0, operationId: null,
    mode: 'initial', items: (async function* () {})(), complete: vi.fn(), cancel: vi.fn() };
  const input = { prepareImage: vi.fn<ConversationInput['prepareImage']>().mockRejectedValue(new Error('Images are not supported by director')), open: vi.fn<ConversationInput['open']>(), submit: vi.fn<ConversationInput['submit']>(),
    snapshot: vi.fn<ConversationInput['snapshot']>(), detach: vi.fn<ConversationInput['detach']>() };
  input.open.mockResolvedValue({ attachmentId: 'attachment', read });
  input.submit.mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  const client = { start: vi.fn<SlackClient['start']>(), postMessage: vi.fn<SlackClient['postMessage']>(),
    updateMessage: vi.fn<SlackClient['updateMessage']>(), postThreadMessage: vi.fn<SlackClient['postThreadMessage']>(),
    stopAccepting: vi.fn(), close: vi.fn<SlackClient['close']>() };
  const posts = new Map<string, { text: string; blocks: KnownBlock[] }>();
  const postResults: SlackDeliveryResult[] = [];
  const updateResults: SlackDeliveryResult[] = [];
  client.postMessage.mockImplementation(async (_channel, text, blocks) => {
    const result = postResults.shift();
    if (result?.kind === 'unavailable') return result;
    const parentTs = posts.size === 0 ? 'posted' : `posted-${posts.size + 1}`;
    posts.set(parentTs, { text, blocks });
    return { kind: 'delivered', parentTs };
  });
  client.updateMessage.mockImplementation(async (thread, text, blocks) => {
    const result = updateResults.shift() ?? { kind: 'delivered' as const };
    if (result.kind === 'delivered') posts.set(thread.parentTs, { text, blocks });
    return result;
  });
  client.postThreadMessage.mockResolvedValue({ kind: 'delivered' });
  const port = createDirectorSlackConversationPort({ configDirectory: '/config', channelId: 'C0DIR', input, client, language });
  return { port, input, client, read, posts, postResults, updateResults };
}
function result(operationId = 'operation') {
  return { kind: 'result' as const, operationId, result: { kind: 'reply' as const, message: 'Director reply' } };
}
function handoffResult(language: 'ja' | 'en' = 'en') {
  return { kind: 'goal_handed_off' as const, revision: 4, managerId: proposal().state.proposals[0]!.managerId,
    operationId: 'handoff-operation', message: getLabel('director.goalHandedOff', language, { id: 'handoff-operation' }) };
}
const version = { revision: 1, stateSequence: 1, operationId: 'operation' };

function proposal(revision = 4) {
  const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision, managerId: conversationId({ kind: 'repository', repositoryDirectory: '/blog' }), repositoryDirectory: '/blog',
    summary: { objective: revision === 4 ? '記事一覧' : '検索付き記事一覧', outOfScope: ['記事編集'], acceptanceCriteria: ['公開記事を一覧できる'], constraints: [] } };
  return { kind: 'pending' as const, state: { conversationId: id, assignment: { kind: 'daemon' as const }, revision,
    proposals: [pending], approvals: [], running: null, interrupted: false } };
}
function proposalButtons(blocks: readonly KnownBlock[]) {
  return blocks.flatMap((block) => block.type === 'actions' ? block.elements.filter((element) => element.type === 'button') : []);
}

function proposalNotice(eventId: string, revision = 4, objective?: string) {
  const saved = proposal(revision).state.proposals[0]!;
  return { id: eventId, message: `Proposal ${eventId}`,
    proposalEvent: { proposals: [{ ...saved, summary: { ...saved.summary, objective: objective ?? saved.summary.objective } }] } };
}

function redisplayNotice(eventId: string) {
  const first = proposalNotice(eventId, 4, 'A'.repeat(60000));
  const second = { ...proposal().state.proposals[0]!, proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    summary: { ...proposal().state.proposals[0]!.summary, objective: '案 B' } };
  return { ...first, proposalEvent: { proposals: [...first.proposalEvent.proposals, second] } };
}

it.each([[-1, false], [0, false], [1, false], [0, true], [1, true]] as const)(
  'continues with the next proposal after fragment %s fails (rejected=%s)', async (failureIndex, rejected) => {
    const { port, client, posts, postResults } = fixture();
    const notice = redisplayNotice('multiple-proposals');
    const [first, second] = notice.proposalEvent.proposals.map((pending) =>
      buildSlackGoalProposal(id, pending, 'en', getLabel('director.dismissProposal', 'en')));
    expect(first!.length).toBeGreaterThan(2);
    if (failureIndex >= 0) {
      for (let index = 0; index < failureIndex; index++) postResults.push({ kind: 'delivered' });
      postResults.push({ kind: 'unavailable', reason: 'offline', ...(rejected ? { rejection: {} } : {}) });
    }
    try {
      await port.notifications.deliver([notice]);
      const sentFirst = failureIndex < 0 ? first! : first!.slice(0, failureIndex);
      const attemptedFirst = failureIndex < 0 ? first! : first!.slice(0, failureIndex + 1);
      expect(client.postMessage.mock.calls.map(([, text, blocks]) => ({ text, blocks })))
        .toEqual([...attemptedFirst, ...second!]);
      expect([...posts.values()]).toEqual([...sentFirst, ...second!]);
      const approve = proposalButtons([...posts.values()].at(-1)!.blocks).find((button) => button.action_id === SLACK_GOAL_APPROVE)!;
      expect(JSON.parse(approve.value!)).toEqual({ conversationId: id,
        proposalId: notice.proposalEvent.proposals[1]!.proposalId, revision: 4 });
      const secondKey = JSON.stringify([notice.id, first!.length]);
      expect(deliveryStates.get(secondKey)).toEqual({ content: JSON.stringify(second![0]), target: endpoint.channelId, completed: true });
      const attempts = client.postMessage.mock.calls.length;
      await port.notifications.deliver([notice]);
      expect(client.postMessage).toHaveBeenCalledTimes(attempts + (rejected ? first!.length - failureIndex : 0));
      expect([...posts.values()]).toEqual([...sentFirst, ...second!, ...(rejected ? first!.slice(failureIndex) : [])]);
      expect(client.updateMessage).not.toHaveBeenCalled();
    } finally { await port.close(); }
  });

it.each(['uncertain', 'deferred', 'completed'] as const)(
  'replays later proposals independently of a saved %s fragment', async (state) => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const retryAt = 1_700_000_030_000;
    const { port, client, posts } = fixture();
    const notice = redisplayNotice('saved-multiple-proposals');
    const [first, second] = notice.proposalEvent.proposals.map((pending) =>
      buildSlackGoalProposal(id, pending, 'en', getLabel('director.dismissProposal', 'en')));
    const firstKey = JSON.stringify([notice.id, 0]);
    const saved = { content: JSON.stringify(first![0]), target: endpoint.channelId, completed: state === 'completed',
      ...(state === 'deferred' ? { rejected: true, retryAt } : {}) };
    deliveryStates.set(firstKey, saved);
    try {
      await port.notifications.deliver([notice]);
      const expected = [...(state === 'completed' ? first!.slice(1) : []), ...second!];
      expect([...posts.values()]).toEqual(expected);
      expect(deliveryStates.get(firstKey)).toEqual(saved);
      expect(deliveryStates.get(JSON.stringify([notice.id, first!.length])))
        .toEqual({ content: JSON.stringify(second![0]), target: endpoint.channelId, completed: true });
      await port.notifications.deliver([notice]);
      expect(client.postMessage).toHaveBeenCalledTimes(expected.length);
      expect([...posts.values()]).toEqual(expected);
      if (state === 'deferred') {
        now.mockReturnValue(retryAt);
        await port.notifications.deliver([notice]);
        expect([...posts.values()]).toEqual([...expected, ...first!]);
        expect(client.postMessage).toHaveBeenCalledTimes(expected.length + first!.length);
      }
    } finally { await port.close(); now.mockRestore(); }
  });

it('posts every saved proposal event with its own buttons and preserves earlier posts', async () => {
  const { port, input, client, posts } = fixture();
  try {
    await port.notifications.deliver([proposalNotice('created')]);
    const original = structuredClone(posts);
    await port.notifications.deliver([proposalNotice('revised', 5), proposalNotice('redisplayed', 5)]);
    expect(client.postMessage).toHaveBeenCalledTimes(3);
    expect(client.updateMessage).not.toHaveBeenCalled();
    expect(posts.get('posted')).toEqual(original.get('posted'));
    const buttons = proposalButtons(posts.get('posted-2')!.blocks);
    expect(buttons.map(button => button.action_id)).toEqual([SLACK_GOAL_APPROVE, SLACK_GOAL_VERIFY_QUINT, SLACK_GOAL_DISMISS]);
    for (const button of buttons) expect(JSON.parse(button.value!)).toEqual({
      conversationId: id, proposalId: proposal().state.proposals[0]!.proposalId, revision: 5,
    });
    await port.notifications.deliver([proposalNotice('revised', 5)]);
    expect(client.postMessage).toHaveBeenCalledTimes(3);
    expect(input.submit).not.toHaveBeenCalled();
  } finally { await port.close(); }
});

it.each([true, false])('retries a rate-limited proposal after its deadline only when rejection is confirmed (%s)', async (rejected) => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  const { port, client, posts, postResults } = fixture();
  const retryAt = Date.now() + 100;
  postResults.push({ kind: 'unavailable', reason: 'rate limited',
    ...(rejected ? { rejection: { retryAt } } : {}) });
  try {
    await port.notifications.deliver([proposalNotice('rate-limited')]);
    expect(client.postMessage).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(100);
    await port.close();
    expect(client.postMessage).toHaveBeenCalledTimes(rejected ? 2 : 1);
    expect(posts.size).toBe(rejected ? 1 : 0);
  } finally {
    await port.close();
    vi.useRealTimers();
  }
});

it('keeps completed fragments and does not blindly resend an unconfirmed fragment', async () => {
  const { port, client, posts, postResults } = fixture();
  try {
    postResults.push({ kind: 'delivered' }, { kind: 'unavailable', reason: 'offline' });
    const notice = proposalNotice('long', 4, 'A'.repeat(30000));
    await port.notifications.deliver([notice]);
    expect(client.postMessage).toHaveBeenCalledTimes(2);
    expect(posts.size).toBe(1);
    const original = structuredClone(posts);
    await port.notifications.deliver([notice]);
    expect(client.postMessage).toHaveBeenCalledTimes(2);
    expect(posts).toEqual(original);
    expect(client.updateMessage).not.toHaveBeenCalled();
  } finally { await port.close(); }
});

it('does not resend a post accepted by Slack when saving its completion fails', async () => {
  const { port, client, posts } = fixture();
  try {
    completeDelivery.mockRejectedValueOnce(new Error('Cannot persist delivery completion'));
    const notice = proposalNotice('accepted-before-interruption');
    await expect(port.notifications.deliver([notice])).rejects.toThrow('Cannot persist delivery completion');
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(posts.size).toBe(1);
    const accepted = structuredClone(posts);
    await port.notifications.deliver([notice]);
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(posts).toEqual(accepted);
    expect(client.updateMessage).not.toHaveBeenCalled();
  } finally { await port.close(); }
});

it.each([SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT])('submits a director %s button as an explicit command with its displayed revision', async (actionId) => {
  const { port, input, client, read } = fixture();
  try {
    const value = JSON.stringify({ conversationId: id, proposalId: proposal().state.proposals[0]!.proposalId, revision: 4 });
    if (actionId === SLACK_GOAL_APPROVE) {
      input.open.mockResolvedValueOnce({ attachmentId: 'confirmation', read: { ...read, items: (async function* () {
        yield { kind: 'state', state: proposal().state } as const;
      })() } });
      await port.receiveAction(endpoint, actionId, value, 'issue-confirmation-request');
      expect(input.submit).not.toHaveBeenCalled();
      const [thread, question, blocks] = client.postThreadMessage.mock.calls[0]!;
      expect(thread).toEqual(endpoint);
      expect(question).toBe('Create an issue for this goal?');
      const skip = proposalButtons(blocks!).find((button) => button.text.text === 'Do not create an issue')!;
      input.open.mockClear();
      client.postThreadMessage.mockClear();
      await port.receiveAction(endpoint, skip.action_id!, skip.value!, 'button-request');
    } else await port.receiveAction(endpoint, actionId, value, 'button-request');
    expect(input.open).toHaveBeenCalledWith(expect.objectContaining({ conversationId: id, assignment: { kind: 'daemon' } }), expect.any(Object));
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ requestId: 'button-request', command:
      actionId === SLACK_GOAL_APPROVE ? { kind: 'approve_summary', proposalId: proposal().state.proposals[0]!.proposalId, revision: 4, conversationId: id, requirePending: true, createIssue: false } : { kind: actionId === SLACK_GOAL_VERIFY_QUINT ? 'verify_summary_quint' : 'dismiss_summary', proposalId: proposal().state.proposals[0]!.proposalId, revision: 4, conversationId: id } }));
    const output = actionId === SLACK_GOAL_APPROVE
      ? { kind: 'error' as const, code: 'failed', message: 'Cannot hand off proposal' }
      : { kind: 'notice' as const, message: getLabel('manager.slackGoalDismiss', 'en') };
    await input.open.mock.calls[0]![1].deliver(id, { ...result(), result: output }, version);
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining(output.message),
      expect.arrayContaining([{ type: 'markdown', text: output.message }]));
    expect(client.postThreadMessage).toHaveBeenCalledOnce();
  } finally { await port.close(); }
});

it.each([SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT])('rejects a director %s button for another conversation', async (actionId) => {
  const { port, input } = fixture();
  try {
    const foreign = conversationId({ kind: 'repository', repositoryDirectory: '/other' });
    await port.receiveAction(endpoint, actionId, JSON.stringify({ conversationId: foreign, revision: 4 }), 'button-request');
    expect(input.open).not.toHaveBeenCalled();
    expect(input.submit).not.toHaveBeenCalled();
  } finally { await port.close(); }
});

it('closes the Slack Issue confirmation without dismissing or registering the proposal', async () => {
  const { port, input, client, read } = fixture('ja');
  const pending = proposal().state.proposals[0]!;
  const value = JSON.stringify({ conversationId: id, proposalId: pending.proposalId, revision: pending.revision });
  input.open.mockResolvedValueOnce({ attachmentId: 'confirmation', read: { ...read, items: (async function* () {
    yield { kind: 'state', state: proposal().state } as const;
  })() } });
  try {
    await port.receiveAction(endpoint, SLACK_GOAL_APPROVE, value);
    const blocks = client.postThreadMessage.mock.calls[0]![2]!;
    const cancel = proposalButtons(blocks).find((button) => button.text.text === '登録案に戻る')!;
    await port.receiveAction({ ...endpoint, messageTs: 'confirmation-message' }, cancel.action_id!, cancel.value!);
    expect(client.updateMessage).toHaveBeenCalledExactlyOnceWith({ channelId: endpoint.channelId, parentTs: 'confirmation-message' },
      '登録案から操作を続けられます。', [{ type: 'section', text: { type: 'plain_text', text: '登録案から操作を続けられます。' } }]);
    expect(input.submit).not.toHaveBeenCalled();
  } finally { await port.close(); }
});

it('updates an existing Slack question through promotion and return and rejects its old thread and buttons while delegated', async () => {
  const { port, input, client } = fixture();
  const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/assigned' };
  let question = createInquiry({ body: 'Which format?', options: ['CSV', 'JSON'] });
  input.open.mockImplementation(async () => ({ attachmentId: 'current', read: {
    transferId: 'current', conversationId: id, revision: 0, stateSequence: 0, operationId: null, mode: 'initial',
    items: (async function* () { if (question.recipient === 'human') yield { kind: 'inquiry' as const, inquiry: { target, question } }; })(),
    complete: vi.fn(), cancel: vi.fn(),
  } }));
  const thread = { ...endpoint, parentTs: 'posted' };
  try {
    await port.delivery.deliver(id, { kind: 'inquiry', target, question }, version);
    expect(client.postMessage).toHaveBeenCalledOnce();
    question = { ...question, recipient: 'director' };
    await port.delivery.deliver(id, { kind: 'inquiry', target, question }, version);
    expect(client.updateMessage).toHaveBeenLastCalledWith({ channelId: 'C0DIR', parentTs: 'posted' }, expect.stringContaining(getLabel('manager.slack.inquiryStatus.director', 'en')), []);
    await port.receive(thread, 'Old reply');
    await port.receiveAction(thread, `${SLACK_INQUIRY_ACTION}_option_0`, 'option_0');
    expect(input.submit).not.toHaveBeenCalled();
    question = { ...question, recipient: 'human' };
    await port.delivery.deliver(id, { kind: 'inquiry', target, question }, version);
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(client.updateMessage).toHaveBeenLastCalledWith({ channelId: 'C0DIR', parentTs: 'posted' }, expect.stringContaining('Which format?'),
      expect.arrayContaining([expect.objectContaining({ type: 'section', accessory: expect.objectContaining({ type: 'button' }) })]));
    await port.receiveAction(thread, `${SLACK_INQUIRY_ACTION}_option_0`, 'option_0');
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: {
      kind: 'answer_question', target, questionId: question.id, answer: { text: 'CSV' }, source: 'slack',
    } }));
    await input.open.mock.calls.at(-1)![1].deliver(id, { ...result(),
      result: { kind: 'answer_saved', answerSaved: true, message: 'Answer saved' } }, version);
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(client.postThreadMessage).toHaveBeenCalledTimes(2);
    expect(client.postThreadMessage).toHaveBeenLastCalledWith({ channelId: 'C0DIR', parentTs: 'posted' },
      expect.stringContaining('Answer saved'), expect.any(Array));
  } finally { await port.close(); }
});

it.each(['CSV', 'make-goal', '/make-goal', '/make-goal one per Issue'])('delivers a human inquiry to Director Slack and saves %s as an answer', async (text) => {
  const { port, input, client, read } = fixture();
  const notice: Extract<PortOutput, { kind: 'inquiry' }> = { kind: 'inquiry',
    target: { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/assigned' },
    question: { id: '650e8400-e29b-41d4-a716-446655440001', kind: 'question', recipient: 'human',
      status: 'pending', body: 'Which output format?' },
  };
  read.items = (async function* () { yield { kind: 'inquiry' as const, inquiry: { target: notice.target, question: notice.question } }; })();
  try {
    await port.delivery.deliver(id, notice, { ...version, operationId: null });

    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining(notice.question.body), expect.any(Array));
    expect(input.submit).not.toHaveBeenCalled();
    await port.receive({ ...endpoint, parentTs: 'posted' }, text);
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: {
      kind: 'answer_question', target: notice.target, questionId: notice.question.id, answer: { text }, source: 'slack',
    } }));
    await input.open.mock.calls.at(-1)![1].deliver(id, { ...result(),
      result: { kind: 'answer_saved', answerSaved: true, message: 'Answer saved' } }, version);
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(client.postThreadMessage).toHaveBeenCalledTimes(2);
    expect(client.postThreadMessage).toHaveBeenLastCalledWith({ channelId: 'C0DIR', parentTs: 'posted' },
      expect.stringContaining('Answer saved'), expect.any(Array));
  } finally { await port.close(); }
});

it.each(['speech', 'inquiry'] as const)('keeps each result destination when %s is admitted before the other route', async (first) => {
  const { port, input, client, read } = fixture();
  const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/assigned' };
  const question = createInquiry({ body: 'Which format?' });
  input.open.mockImplementation(async () => ({ attachmentId: `attachment-${input.open.mock.calls.length}`, read: {
    ...read, items: (async function* () { yield { kind: 'inquiry' as const, inquiry: { target, question } }; })(),
  } }));
  try {
    await port.delivery.deliver(id, { kind: 'inquiry', target, question }, version);
    const routes = first === 'speech' ? ['speech', 'inquiry'] as const : ['inquiry', 'speech'] as const;
    const deliveries = new Map<string, ConversationDelivery>();
    for (const route of routes) {
      input.submit.mockResolvedValueOnce({ kind: 'accepted', operationId: route });
      await port.receive(route === 'speech' ? endpoint : { ...endpoint, parentTs: 'posted' }, route === 'speech' ? 'status' : 'CSV');
      deliveries.set(route, input.open.mock.calls.at(-1)![1]);
    }
    client.postMessage.mockClear();
    client.postThreadMessage.mockClear();
    for (const route of routes) {
      const output = { ...result(route), result: { kind: 'reply' as const, message: `${route} result` } };
      for (const delivery of deliveries.values()) await delivery.deliver(id, output, { ...version, operationId: route });
    }
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining('speech result'),
      expect.arrayContaining([{ type: 'markdown', text: 'speech result' }]));
    expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith({ channelId: 'C0DIR', parentTs: 'posted' },
      expect.stringContaining('inquiry result'), expect.arrayContaining([{ type: 'markdown', text: 'inquiry result' }]));
  } finally { await port.close(); }
});

it('posts a long Director reply once as full text after escaping mentions', async () => {
  const { port, input, client } = fixture();
  try {
    await port.receive(endpoint, 'status');
    const mention = '<!channel>';
    const body = 'あ'.repeat(12_000 - mention.length) + mention;
    const delivery = input.open.mock.calls[0]![1];
    await delivery.deliver(id, { ...result(), result: { kind: 'reply', message: body } }, version);

    const heading = getLabel('director.slackStatuses.result', 'en');
    const text = heading + '\n\n' + body.replace(mention, '&lt;!channel>');
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', text, []);
    expect(client.postThreadMessage).toHaveBeenCalledOnce();
    expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  } finally { await port.close(); }
});

it('acknowledges queued speech in its thread and posts the result to the channel without source references', async () => {
  const { port, input, client } = fixture();
  input.submit.mockResolvedValueOnce({ kind: 'accepted', operationId: 'operation', queuedMessageCount: 2 });
  await port.receive(endpoint, 'status');
  expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith({ channelId: endpoint.channelId, parentTs: endpoint.parentTs },
    expect.stringContaining('operation'), expect.arrayContaining([expect.objectContaining({ type: 'header' })]));
  expect(input.detach).not.toHaveBeenCalled();
  const delivery = input.open.mock.calls[0]![1];
  await delivery.deliver(id, result(), version);
  const heading = getLabel('director.slackStatuses.result', 'en');
  const hint = getLabel('director.slackProposalHint', 'en');
  expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', [heading, 'Director reply', hint].join('\n\n'), [
    { type: 'header', text: { type: 'plain_text', text: heading } },
    { type: 'markdown', text: 'Director reply' },
    { type: 'context', elements: [{ type: 'plain_text', text: hint }] },
  ]);
  expect(client.postThreadMessage).toHaveBeenCalledOnce();
  for (const [, text, blocks] of client.postMessage.mock.calls) {
    const payload = text + JSON.stringify(blocks);
    for (const source of [endpoint.userId, endpoint.parentTs, 'slack.com/archives/', 'thread_ts', 'reply_broadcast']) {
      expect(payload).not.toContain(source);
    }
    expect(payload).not.toMatch(/<[@!]/u);
  }
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  await port.close();
});

it.each(['reply', 'error'] as const)('does not post an empty %s result after acknowledging speech', async (kind) => {
  const { port, input, client } = fixture();
  try {
    await port.receive(endpoint, 'status');
    await input.open.mock.calls[0]![1].deliver(id, { ...result(), result: kind === 'reply'
      ? { kind, message: '' } : { kind, code: 'interrupted', message: '' } }, version);
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(client.postThreadMessage).toHaveBeenCalledOnce();
    expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  } finally { await port.close(); }
});

it.each([
  { code: 'failed', message: 'Director turn failed' },
  { code: 'interrupted', message: 'Turn interrupted' },
])('posts an admitted $code result to the channel with the failure heading', async ({ code, message }) => {
  const { port, input, client } = fixture();
  try {
    await port.receive(endpoint, 'status');
    await input.open.mock.calls[0]![1].deliver(id, { ...result(), result: { kind: 'error', code, message } }, version);
    const heading = getLabel('director.slackStatuses.error', 'en');
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', heading + '\n\n' + message, [
      { type: 'header', text: { type: 'plain_text', text: heading } }, { type: 'markdown', text: message },
    ]);
    expect(client.postThreadMessage).toHaveBeenCalledOnce();
    expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  } finally { await port.close(); }
});

it('sanitizes secrets and escapes mentions in a channel reply', async () => {
  const { port, input, client } = fixture();
  try {
    await port.receive(endpoint, 'status');
    await input.open.mock.calls[0]![1].deliver(id, { ...result(), result: {
      kind: 'reply', message: 'Status <!channel> <@U0AAA> token=private-value',
    } }, version);
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining('Status &lt;!channel> &lt;@U0AAA>'),
      expect.arrayContaining([{ type: 'markdown', text: expect.stringContaining('Status &lt;!channel> &lt;@U0AAA>') }]));
    for (const [, text, blocks] of client.postMessage.mock.calls) {
      const payload = text + JSON.stringify(blocks);
      expect(payload).not.toContain('private-value');
      expect(payload).not.toMatch(/<[@!]/u);
    }
    expect(client.postThreadMessage).toHaveBeenCalledOnce();
  } finally { await port.close(); }
});

it('omits a failed PR command body from the channel error', async () => {
  const { port, input, client } = fixture();
  try {
    await port.receive(endpoint, 'status');
    await input.open.mock.calls[0]![1].deliver(id, { ...result(), result: {
      kind: 'error', code: 'failed', message: 'Command failed: gh pr create --body private-pr-body',
    } }, version);
    const omitted = getLabel('manager.slack.failureDetailOmitted', 'en');
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR',
      getLabel('director.slackStatuses.error', 'en') + '\n\n' + omitted,
      expect.arrayContaining([{ type: 'markdown', text: omitted }]));
    expect(client.postThreadMessage).toHaveBeenCalledOnce();
  } finally { await port.close(); }
});

it('suppresses a goal_registered result while releasing its speech attachment', async () => {
  const { port, input, client } = fixture();
  try {
    await port.receive(endpoint, 'status');
    await input.open.mock.calls[0]![1].deliver(id, { ...result(), result: { kind: 'goal_registered', goal: goalRecord() } }, version);
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(client.postThreadMessage).toHaveBeenCalledOnce();
    expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  } finally { await port.close(); }
});

it.each(['ja', 'en'] as const)('returns queue capacity rejection only to the originating Slack thread (%s)', async (lang) => {
  const { port, input, client } = fixture();
  const message = getLabel('manager.conversation.queue_full', lang);
  input.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message });
  await port.receive(endpoint, 'capacity request');
  expect(input.submit).toHaveBeenCalledOnce();
  expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(
    { channelId: endpoint.channelId, parentTs: endpoint.parentTs }, expect.stringContaining(message), expect.any(Array));
  expect(client.postMessage).not.toHaveBeenCalled();
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  await port.close();
});

it('binds Slack speech to the daemon conversation and preserves the original message', async () => {
  const { port, input, read } = fixture();
  await port.receive(endpoint, '/make-goal\n```text\nmessage\n```');
  const bindingKey = JSON.stringify(['T1', 'C0DIR', endpoint.parentTs]);
  expect(input.open).toHaveBeenCalledWith({ conversationId: id, assignment: { kind: 'daemon' },
    binding: { port: 'slack', key: bindingKey, counterpart: { namespace: 'slack-thread', id: bindingKey } },
    speaker: { namespace: 'slack-user', id: JSON.stringify(['T1', 'U0AAA']) } }, expect.any(Object));
  expect(input.submit).toHaveBeenCalledWith(expect.objectContaining({ command: { kind: 'message', text: '/make-goal\n```text\nmessage\n```' } }));
  expect(read.cancel).toHaveBeenCalledOnce();
  await port.close();
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
});

it.each(['ja', 'en'] as const)('sends single and batch Director requests by command name in Slack (%s)', async (lang) => {
  const { port, input } = fixture(lang);
  try {
    for (const text of ['`make-goal`', '> make-goal', '  make-goal  ', '/make-goal', 'make-goal 音声入力の件',
      '/make-goal 音声入力の件', 'make-goals', '/make-goals', 'make-goals 1 Issue に1案', '/make-goals 1 Issue に1案']) {
      await port.receive(endpoint, text);
    }

    const commands = input.submit.mock.calls.map(([submission]) => submission.command);
    expect(commands).toEqual([
      { kind: 'message', text: '`make-goal`' },
      { kind: 'message', text: '> make-goal' },
      expect.objectContaining({ kind: 'message', requestProposal: true }),
      expect.objectContaining({ kind: 'message', requestProposal: true }),
      expect.objectContaining({ kind: 'message', requestProposal: true, text: expect.stringContaining('音声入力の件') }),
      expect.objectContaining({ kind: 'message', requestProposal: true, text: expect.stringContaining('音声入力の件') }),
      expect.objectContaining({ kind: 'message', requestProposal: true, requestProposalBatch: true }),
      expect.objectContaining({ kind: 'message', requestProposal: true, requestProposalBatch: true }),
      expect.objectContaining({ kind: 'message', requestProposal: true, requestProposalBatch: true, text: expect.stringContaining('1 Issue に1案') }),
      expect.objectContaining({ kind: 'message', requestProposal: true, requestProposalBatch: true, text: expect.stringContaining('1 Issue に1案') }),
    ]);
    for (const command of commands.slice(2, 6)) expect(command).not.toHaveProperty('requestProposalBatch', true);
  } finally { await port.close(); }
});

it('posts an immediate result once to the channel and detaches after failed delivery without a thread fallback', async () => {
  const { port, input, client, read } = fixture();
  let delivery!: ConversationDelivery;
  input.open.mockImplementationOnce(async (_open, value) => { delivery = value; return { attachmentId: 'attachment', read }; });
  let delivering!: ReturnType<ConversationDelivery['deliver']>;
  let completeSubmit!: () => void;
  const submitPending = new Promise<void>((resolve) => { completeSubmit = resolve; });
  input.submit.mockImplementationOnce(async () => {
    delivering = delivery.deliver(id, result(), version);
    await submitPending;
    return { kind: 'accepted', operationId: 'operation' };
  });
  client.postMessage.mockResolvedValueOnce({ kind: 'unavailable', reason: 'failed' });
  const receiving = port.receive(endpoint, 'status');
  try {
    await vi.waitFor(() => expect(input.submit).toHaveBeenCalledOnce());
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(client.postThreadMessage).not.toHaveBeenCalled();
  } finally {
    completeSubmit();
    await receiving;
  }
  expect(await delivering).toEqual({ kind: 'unavailable', reason: 'failed' });
  expect(await delivery.deliver(id, result(), version)).toEqual({ kind: 'delivered' });
  expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining('Director reply'),
    expect.arrayContaining([{ type: 'markdown', text: 'Director reply' }]));
  expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith({ channelId: 'C0DIR', parentTs: endpoint.parentTs },
    expect.stringContaining(getLabel('director.slackAcceptance', 'en', { id: 'operation' })), expect.any(Array));
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  await port.close();
  expect(input.detach).toHaveBeenCalledOnce();
});

it.each(['duplicate', 'terminal replay'] as const)('releases an attachment without consuming an existing result target on %s', async (scenario) => {
  const { port, input, client, read } = fixture();
  await port.receive(endpoint, 'status', 'first-request');
  const firstDelivery = input.open.mock.calls[0]![1];
  let replayDelivery!: ConversationDelivery;
  input.open.mockImplementationOnce(async (_open, delivery) => {
    replayDelivery = delivery;
    return { attachmentId: 'replay-attachment', read };
  });
  let earlyResult!: ReturnType<ConversationDelivery['deliver']>;
  input.submit.mockImplementationOnce(async () => {
    earlyResult = replayDelivery.deliver(id, result(), version);
    return { kind: 'accepted', operationId: 'operation', ...(scenario === 'terminal replay' ? { terminalReplay: true } : {}) };
  });
  if (scenario === 'terminal replay') await firstDelivery.deliver(id, result(), version);
  await port.receive(endpoint, 'status', 'replay-request');
  expect(await earlyResult).toEqual({ kind: 'delivered' });
  expect(await replayDelivery.deliver(id, result(), version)).toEqual({ kind: 'delivered' });
  expect(input.detach.mock.calls.filter(([attachmentId]) => attachmentId === 'replay-attachment')).toHaveLength(1);
  expect(client.postThreadMessage).toHaveBeenCalledOnce();
  if (scenario === 'duplicate') {
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(input.detach).not.toHaveBeenCalledWith('attachment');
    await firstDelivery.deliver(id, result(), version);
  }
  expect(client.postMessage).toHaveBeenCalledOnce();
  await port.close();
  expect(input.detach).toHaveBeenCalledTimes(2);
});

it.each(['unavailable', 'rejects'] as const)('unblocks a matching result after its acknowledgement %s', async (failure) => {
  const { port, input, client } = fixture();
  let failAcknowledgement!: () => void;
  const failed = new Promise<void>((resolve) => { failAcknowledgement = resolve; });
  client.postThreadMessage.mockImplementationOnce(async () => {
    await failed;
    if (failure === 'rejects') throw new Error('Slack response lost');
    return { kind: 'unavailable', reason: 'Slack response unavailable' };
  });
  const receiving = port.receive(endpoint, 'status');
  let delivering: ReturnType<ConversationDelivery['deliver']> | undefined;
  const tracked = vi.fn();
  function trackSlackPost<T>(posting: Promise<T>): Promise<T> { tracked(); return posting; }
  try {
    await vi.waitFor(() => expect(client.postThreadMessage).toHaveBeenCalledOnce());
    const delivery = input.open.mock.calls[0]![1];
    delivering = delivery.deliver(id, result(), version, undefined, trackSlackPost);
    await vi.waitFor(() => expect(tracked).toHaveBeenCalledOnce());
    expect(client.postMessage).not.toHaveBeenCalled();
  } finally {
    failAcknowledgement();
    await Promise.all([receiving, delivering]);
  }
  expect(client.postThreadMessage).toHaveBeenCalledTimes(failure === 'rejects' ? 2 : 1);
  expect(client.postMessage).toHaveBeenCalledOnce();
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  await port.close();
});

it('rejects results from another conversation or operation and delivers admitted work after receiving stops', async () => {
  const { port, input, client } = fixture();
  await port.receive(endpoint, 'status');
  client.postThreadMessage.mockClear();
  const delivery = input.open.mock.calls[0]![1];
  await delivery.deliver('other', result(), version);
  await delivery.deliver(id, result('other'), { ...version, operationId: 'other' });
  await delivery.deliver(id, result(), { ...version, operationId: 'other' });
  expect(client.postThreadMessage).not.toHaveBeenCalled();
  expect(client.postMessage).not.toHaveBeenCalled();
  port.stopAccepting();
  await port.receive(endpoint, 'ignored');
  expect(input.submit).toHaveBeenCalledOnce();
  await delivery.deliver(id, result(), version);
  expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining('Director reply'), expect.any(Array));
  expect(client.postThreadMessage).not.toHaveBeenCalled();
  expect(input.detach).toHaveBeenCalledOnce();
  await port.close();
});

it('releases only the matching registration attachment and leaves proposal updates to the shared delivery', async () => {
  const { port, input, client } = fixture();
  await port.notifications.deliver([proposalNotice('created')]);
  await port.receiveAction(endpoint, 'takt_goal_issue_skip', JSON.stringify({ conversationId: id, proposalId: proposal().state.proposals[0]!.proposalId, revision: 4 }));
  const delivery = input.open.mock.calls[0]![1];
  const registered = { kind: 'result' as const, operationId: 'operation',
    result: handoffResult() };
  await delivery.deliver('other', registered, version);
  await delivery.deliver(id, registered, { ...version, operationId: 'other' });
  await delivery.deliver(id, { ...registered, operationId: 'other' }, { ...version, operationId: 'other' });
  expect(input.detach).not.toHaveBeenCalled();
  await delivery.deliver(id, registered, version);
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  await port.delivery.deliver(id, registered, version);
  await port.notifications.deliver([{ id: 'completed', message: registered.result.message, proposalEvent: { proposals: [] } }]);
  expect(client.updateMessage).not.toHaveBeenCalled();
  expect(client.postMessage).toHaveBeenLastCalledWith('C0DIR', registered.result.message, []);
  expect(client.postThreadMessage).toHaveBeenCalledOnce();
  await port.close();
  expect(input.detach).toHaveBeenCalledOnce();
});

it.each(['capacity', 'error', 'open failure', 'submit failure'] as const)('does not resubmit after %s and releases any attachment', async (outcome) => {
  const { port, input, client } = fixture();
  if (outcome === 'capacity') input.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message: 'Queue full' });
  if (outcome === 'error') input.submit.mockResolvedValueOnce({ kind: 'error', code: 'storage_error', message: 'Cannot save' });
  if (outcome === 'open failure') input.open.mockRejectedValueOnce(new ConversationError('queue_full'));
  if (outcome === 'submit failure') input.submit.mockRejectedValueOnce(new Error('xapp-private xoxb-private'));
  await port.receive(endpoint, 'status');
  expect(input.submit).toHaveBeenCalledTimes(outcome === 'open failure' ? 0 : 1);
  expect(input.detach).toHaveBeenCalledTimes(outcome === 'open failure' ? 0 : 1);
  expect(client.postThreadMessage).toHaveBeenCalledOnce();
  for (const [, text] of client.postThreadMessage.mock.calls) {
    for (const secret of ['xapp-private', 'xoxb-private']) expect(text).not.toContain(secret);
  }
  await port.close();
});

it('does not submit after admission closes while open is pending', async () => {
  const { port, input, read } = fixture();
  let finishOpen!: (value: Awaited<ReturnType<ConversationInput['open']>>) => void;
  input.open.mockReturnValueOnce(new Promise((resolve) => { finishOpen = resolve; }));
  const receiving = port.receive(endpoint, 'status');
  await vi.waitFor(() => expect(input.open).toHaveBeenCalledOnce());
  port.stopAccepting();
  const closing = port.close();
  finishOpen({ attachmentId: 'attachment', read });
  await Promise.all([receiving, closing]);
  expect(input.submit).not.toHaveBeenCalled();
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
});

it.each(['delivered', 'unavailable'] as const)('posts one notification batch and awaits its %s outcome before close', async (kind) => {
  const { port, client } = fixture();
  let finishPost!: (value: Awaited<ReturnType<SlackClient['postMessage']>>) => void;
  client.postMessage.mockReturnValueOnce(new Promise((resolve) => { finishPost = resolve; }));
  await port.notifications.deliver([]);
  expect(client.postMessage).not.toHaveBeenCalled();
  port.stopAccepting();
  const sending = port.notifications.deliver([{ id: 'one', message: 'Completed A' }, { id: 'two', message: 'Decide B' }]);
  expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining('Completed A\n\nDecide B'), expect.arrayContaining([{ type: 'markdown', text: 'Completed A' }, { type: 'markdown', text: 'Decide B' }]));
  let closed = false;
  const closing = port.close().then(() => { closed = true; });
  await Promise.resolve();
  expect(closed).toBe(false);
  finishPost(kind === 'delivered' ? { kind, parentTs: 'posted' } : { kind, reason: 'unavailable' });
  await Promise.all([sending, closing]);
  await port.notifications.deliver([{ id: 'late', message: 'ignored' }]);
  expect(client.postMessage).toHaveBeenCalledOnce();
});


it.each(['delivered', 'unavailable'] as const)('returns the actual Slack result for a preparation notice (%s)', async (kind) => {
  const { port, client } = fixture();
  const result = kind === 'delivered' ? { kind, parentTs: 'posted' } : { kind, reason: 'unavailable' };
  client.postMessage.mockResolvedValueOnce(result);
  try {
    await expect(port.deliverPreparedNotice('Preparation completed · PR #313')).resolves.toMatchObject({ kind });
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining('PR #313'), expect.arrayContaining([
      { type: 'markdown', text: '**Preparation completed · PR #313**' },
    ]));
  } finally { await port.close(); }
});

it('bounds each notification payload after escaping mentions and keeps a TUI link for details', async () => {
  const { port, client } = fixture();
  const long = '<@🚦'.repeat(7_000);
  try {
    await port.notifications.deliver([{ id: 'long', message: long }, { id: 'other', message: 'Other notice' }]);
    expect(client.postMessage).toHaveBeenCalledTimes(2);
    for (const [, text, blocks] of client.postMessage.mock.calls) {
      const markdown = blocks.flatMap((block) => block.type === 'markdown' ? [block.text] : []).join('');
      expect(markdown.length).toBeLessThanOrEqual(12_000);
      expect(markdown).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(text).not.toContain('<@');
    }
    const [, text] = client.postMessage.mock.calls[0]!;
    expect(text).toContain('In the Director TUI, ask for notification long');
  } finally { await port.close(); }
});

it.each(['What can go wrong?', 'make-goal', '/make-goal'])('keeps %s as discussion in the bound question thread without saving an answer', async (text) => {
  const { port, input, client, read } = fixture();
  const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/assigned' };
  const question = createInquiry({ kind: 'operation_request', body: 'Check the output.' });
  read.items = (async function* () { yield { kind: 'inquiry' as const, inquiry: { target, question, objective: 'Prepare report' } }; })();
  try {
    await port.delivery.deliver(id, { kind: 'inquiry', target, question }, version);
    await port.receive({ ...endpoint, parentTs: 'posted' }, `相談: ${text}`);
    const [submission] = input.submit.mock.calls[0]!;
    expect(submission.command).toEqual({ kind: 'message', text: expect.stringContaining(question.id) });
    expect(submission.command).toMatchObject({ text: expect.stringContaining(target.repositoryDirectory) });
    expect(submission.command).toMatchObject({ text: expect.stringContaining(text) });
    expect(client.postThreadMessage.mock.calls[0]?.[0].parentTs).toBe('posted');
    await input.open.mock.calls.at(-1)![1].deliver(id, result(), version);
    expect(client.postMessage).toHaveBeenCalledOnce();
    expect(client.postThreadMessage).toHaveBeenCalledTimes(2);
    expect(client.postThreadMessage).toHaveBeenLastCalledWith({ channelId: 'C0DIR', parentTs: 'posted' },
      expect.stringContaining('Director reply'), expect.any(Array));
  } finally { await port.close(); }
});
