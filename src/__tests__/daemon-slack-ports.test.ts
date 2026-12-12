import { beforeEach, expect, it, vi } from 'vitest';
import { createDaemonSlackPorts, dispatchSlackEvent } from '../features/daemon/slackPorts.js';
import type { SlackClient, SlackEvent } from '../infra/slack/client.js';
import type { ConversationInput, SnapshotItem, SnapshotRead } from '../features/manager/conversationPort.js';
import type { createSlackConversationPort } from '../features/manager/slackConversationPort.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { conversationId } from '../infra/conversations/identity.js';
import { SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT } from '../features/manager/slackConversationPort.js';
import { getLabel } from '../shared/i18n/index.js';

function goalAction(channelId: string, userId: string, actionId: string, value: string, parentTs?: string): SlackEvent {
  return { type: 'interactive', body: { type: 'block_actions', team: { id: 'T1' }, channel: { id: channelId }, user: { id: userId },
    container: { type: 'message', channel_id: channelId, message_ts: 'posted' },
    message: { ts: 'posted', ...(parentTs === undefined ? {} : { thread_ts: parentTs }) },
    actions: [{ type: 'button', action_id: actionId, value }] } };
}

const doubles = vi.hoisted(() => ({ error: vi.fn(), port: vi.fn() }));
vi.mock('../shared/utils/debug.js', () => ({ createLogger: () => ({ error: doubles.error }) }));
vi.mock('../features/manager/slackConversationPort.js', () => ({ createSlackConversationPort: doubles.port,
  SLACK_GOAL_APPROVE: 'takt_goal_approve', SLACK_GOAL_DISMISS: 'takt_goal_dismiss', SLACK_GOAL_VERIFY_QUINT: 'takt_goal_verify_quint' }));
const input: ConversationInput = { prepareImage: vi.fn<ConversationInput['prepareImage']>().mockRejectedValue(new Error('Images are not supported by Slack')), open: vi.fn(), submit: vi.fn(), snapshot: vi.fn(), detach: vi.fn() };
beforeEach(() => {
  vi.resetAllMocks();
});
type SlackPort = ReturnType<typeof createSlackConversationPort>;
function mockPort(receive: ReturnType<typeof vi.fn>) {
  return {
    receive: receive as SlackPort['receive'],
    isInquiryThread: vi.fn<SlackPort['isInquiryThread']>().mockResolvedValue(false),
    receiveAction: vi.fn<SlackPort['receiveAction']>(),
  };
}
function message(overrides: Record<string, unknown> = {}): SlackEvent {
  return { type: 'events_api', body: { team_id: 'T1', event: {
    type: 'message', channel: 'C0123', user: 'U0AAA', ts: '1700000000.000001', text: '状況は？', ...overrides,
  } } };
}
it('dispatches authorized messages preserving thread and user identity', async () => {
  const receive = vi.fn();
  const ports = new Map([['C0123', { allowedUserIds: ['U0AAA'], port: mockPort(receive) }]]);
  await dispatchSlackEvent(message(), ports);
  await dispatchSlackEvent(message({ thread_ts: '1700000000.000001', ts: '1700000000.000002' }), ports);
  expect(receive.mock.calls).toEqual(Array.from({ length: 2 }, () => [
    { teamId: 'T1', channelId: 'C0123', userId: 'U0AAA', parentTs: '1700000000.000001' }, '状況は？', expect.any(String),
  ]));
});
it('dispatches a broadcast reply once using its own text and parent thread', async () => {
  const receive = vi.fn();
  await dispatchSlackEvent(message({ subtype: 'thread_broadcast', text: '返信本文',
    ts: '1700000000.000003', thread_ts: '1700000000.000001',
    root: { text: '親投稿', ts: '1700000000.000001' },
  }), new Map([['C0123', { allowedUserIds: ['U0AAA'], port: mockPort(receive) }]]));
  expect(receive).toHaveBeenCalledExactlyOnceWith(
    { teamId: 'T1', channelId: 'C0123', userId: 'U0AAA', parentTs: '1700000000.000001' }, '返信本文', expect.any(String),
  );
});
it.each([{ user: 'U0BBB' }, { channel: 'C0999' }, { channel_type: 'im' }, { channel_type: 'mpim' }, { bot_id: 'B1' }])(
  'filters broadcast replies with %j', async (overrides) => {
    const receive = vi.fn();
    await dispatchSlackEvent(message({ subtype: 'thread_broadcast', thread_ts: '1700000000.000001', ...overrides }),
      new Map([['C0123', { allowedUserIds: ['U0AAA'], port: mockPort(receive) }]]));
    expect(receive).not.toHaveBeenCalled();
  },
);
it.each([
  { user: 'U0BBB' }, { channel: 'C0999' }, { channel_type: 'im' }, { channel_type: 'mpim' },
  { bot_id: 'B1' }, { subtype: 'bot_message' }, { subtype: 'message_deleted' },
  { subtype: 'message_changed', message: { user: 'U0AAA', text: 'edited', ts: '1700000000.000001' } },
  { text: undefined }, { ts: 1700000000.000001 }, { thread_ts: 1 },
])('ignores unauthorized or non-message input %j', async (overrides) => {
  const receive = vi.fn();
  await dispatchSlackEvent(message(overrides), new Map([['C0123', { allowedUserIds: ['U0AAA'], port: mockPort(receive) }]]));
  expect(receive).not.toHaveBeenCalled();
});
it('does not treat interactive events as conversation messages', async () => {
  const receive = vi.fn();
  const ports = new Map([['C0123', { allowedUserIds: ['U0AAA'], port: mockPort(receive) }]]);
  for (const id of ['U0AAA', 'U0BBB']) await dispatchSlackEvent({ type: 'interactive', body: {
    team: { id: 'T1' }, channel: { id: 'C0123' }, user: { id }, type: 'block_actions',
  } }, ports);
  expect(receive).not.toHaveBeenCalled();
});

it('dispatches an authorized button with its exact parent and action while rejecting an unauthorized user', async () => {
  const port = mockPort(vi.fn());
  const ports = new Map([['C0123', { allowedUserIds: ['U0AAA'], port }]]);
  const body = { type: 'block_actions', team: { id: 'T1' }, channel: { id: 'C0123' }, trigger_id: 'trigger',
    container: { type: 'message', channel_id: 'C0123', message_ts: '1700000000.000001' }, message: { ts: '1700000000.000001' },
    actions: [{ type: 'button', action_id: 'action', value: 'choice' }] };
  for (const userId of ['U0BBB', 'U0AAA']) await dispatchSlackEvent({ type: 'interactive', body: { ...body, user: { id: userId } } }, ports);
  expect(port.receiveAction).toHaveBeenCalledExactlyOnceWith({ teamId: 'T1', channelId: 'C0123', userId: 'U0AAA', parentTs: '1700000000.000001' },
    'action', 'choice', expect.any(String));
  expect(port.receive).not.toHaveBeenCalled();
});

function directorFixture() {
  const client = { start: vi.fn<SlackClient['start']>(), postMessage: vi.fn<SlackClient['postMessage']>(),
    updateMessage: vi.fn<SlackClient['updateMessage']>().mockResolvedValue({ kind: 'delivered' }), postThreadMessage: vi.fn<SlackClient['postThreadMessage']>(),
    stopAccepting: vi.fn(), close: vi.fn<SlackClient['close']>() };
  client.start.mockResolvedValue(undefined);
  client.postMessage.mockResolvedValue({ kind: 'delivered', parentTs: 'posted' });
  client.postThreadMessage.mockResolvedValue({ kind: 'delivered' });
  const read: SnapshotRead = { transferId: 'read', conversationId: conversationId({ kind: 'daemon' }), revision: 0, stateSequence: 0, operationId: null,
    mode: 'initial', items: (async function* () {})(), cancel: vi.fn(), complete: vi.fn() };
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'director-attachment', read });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'director-operation' });
  const factory = vi.fn(() => client);
  const options = { repositories: [{ repositoryDirectory: '/repo', resolveAssignment: async () => ({ kind: 'repository' as const, repositoryDirectory: '/repo', repositoryDirectories: ['/repo'] }), channelId: 'C0123', language: 'en' as const }], configDirectory: process.env.TAKT_CONFIG_DIR!, input,
    tokens: { appToken: 'app', botToken: 'bot' }, clientFactory: factory, managerAllowedUserIds: ['U0BBB'],
    director: { slack: { channelId: 'C0DIR', allowedUserIds: ['U0AAA'] }, language: 'en' as const } };
  return { client, factory, options, read };
}

it.each(['channel', 'thread', 'broadcast', 'button'] as const)(
  'applies one exact Manager allowlist to two repositories for %s input', async (route) => {
    const { client, options } = directorFixture();
    const managerPorts = ['C_REPO', 'C_SECOND'].map(() => ({ ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() }));
    for (const port of managerPorts) doubles.port.mockReturnValueOnce(port);
    const repositories = ['C_REPO', 'C_SECOND'].map((channelId, index) => ({
      ...options.repositories[0]!, channelId, repositoryDirectory: `/repo-${index}`,
    }));
    const ports = await createDaemonSlackPorts({ ...options, repositories, managerAllowedUserIds: ['U_ALLOWED'] });
    try {
      const receive = client.start.mock.calls[0]![0];
      for (const channel of ['C_REPO', 'C_SECOND']) {
        for (const user of ['U_OTHER', 'U_ALLOWED_suffix', 'u_allowed', ' U_ALLOWED', 'U_ALLOWED']) {
          await receive(route === 'button' ? goalAction(channel, user, 'takt_inquiry_answer_option_0', 'option_0')
            : message({ channel, user, ...(route === 'channel' ? {} : { thread_ts: 'parent' }),
              ...(route === 'broadcast' ? { subtype: 'thread_broadcast' } : {}) }));
        }
      }
      await receive(message({ channel: 'C_OTHER', user: 'U_ALLOWED' }));
      for (const [index, port] of managerPorts.entries()) {
        const channelId = repositories[index]!.channelId;
        if (route === 'button') {
          expect(port.receiveAction).toHaveBeenCalledExactlyOnceWith(
            { teamId: 'T1', channelId, userId: 'U_ALLOWED', parentTs: 'posted' },
            'takt_inquiry_answer_option_0', 'option_0', expect.any(String));
          expect(port.receive).not.toHaveBeenCalled();
        } else {
          expect(port.receive).toHaveBeenCalledExactlyOnceWith(
            { teamId: 'T1', channelId, userId: 'U_ALLOWED', parentTs: route === 'channel' ? '1700000000.000001' : 'parent' },
            '状況は？', expect.any(String));
          expect(port.receiveAction).not.toHaveBeenCalled();
        }
      }
    } finally { await ports.close(); }
  },
);

it('rejects every Manager route with an empty allowlist while keeping its notification port', async () => {
  const { client, options } = directorFixture();
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn(),
    delivery: { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) } };
  doubles.port.mockReturnValue(managerPort);
  const ports = await createDaemonSlackPorts({ ...options, managerAllowedUserIds: [], director: undefined });
  try {
    const receive = client.start.mock.calls[0]![0];
    for (const overrides of [{}, { thread_ts: 'parent' }, { thread_ts: 'parent', subtype: 'thread_broadcast' }]) {
      await receive(message(overrides));
    }
    await receive(goalAction('C0123', 'U0AAA', 'takt_inquiry_answer_option_0', 'option_0'));
    expect(managerPort.receive).not.toHaveBeenCalled();
    expect(managerPort.receiveAction).not.toHaveBeenCalled();
    expect(doubles.port).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channelId: 'C0123' }));
    const output = { kind: 'notice' as const, id: 'notice', message: '通知' };
    const version = { revision: 0, stateSequence: 0, operationId: null };
    await ports.delivery.deliver('manager', output, version);
    expect(managerPort.delivery.deliver).toHaveBeenCalledExactlyOnceWith('manager', output, version);
  } finally { await ports.close(); }
});

it.each([SLACK_GOAL_APPROVE, SLACK_GOAL_DISMISS, SLACK_GOAL_VERIFY_QUINT])('routes the emitted director %s button from a parent post using only the director allowlist', async (actionId) => {
  const { client, options, read } = directorFixture();
  const managerPort = { ...mockPort(vi.fn()), delivery: { deliver: vi.fn(async () => ({ kind: 'delivered' as const })) },
    stopAccepting: vi.fn(), close: vi.fn() };
  doubles.port.mockReturnValue(managerPort);
  const ports = await createDaemonSlackPorts({ ...options,
    repositories: [{ ...options.repositories[0]!, channelId: 'C0DIR' }] });
  try {
    const id = conversationId({ kind: 'daemon' });
    const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, repositoryDirectory: '/blog',
      managerId: conversationId({ kind: 'repository', repositoryDirectory: '/blog' }),
      summary: { objective: '記事一覧', outOfScope: [], acceptanceCriteria: ['一覧できる'], constraints: [] } };
    await ports.notifications.deliver([{ id: `proposal-${actionId}`, message: '記事一覧', proposalEvent: { proposals: [pending] } }]);
    expect(client.postMessage).toHaveBeenCalledOnce();
    const blocks = client.postMessage.mock.calls[0]![2];
    const button = blocks.flatMap((block) => block.type === 'actions' ? block.elements : [])
      .find((element) => element.type === 'button' && element.action_id === actionId);
    if (button?.type !== 'button' || button.value === undefined) throw new Error('Expected a director proposal button');
    const receive = client.start.mock.calls[0]![0];
    await receive(goalAction('C0DIR', 'U0BBB', actionId, button.value));
    expect(input.open).not.toHaveBeenCalled();
    expect(input.submit).not.toHaveBeenCalled();
    expect(managerPort.receiveAction).not.toHaveBeenCalled();

    if (actionId === SLACK_GOAL_APPROVE) {
      vi.mocked(input.open).mockResolvedValueOnce({ attachmentId: 'confirmation', read: { ...read, items: (async function* () {
        yield { kind: 'state', state: { conversationId: id, assignment: { kind: 'daemon' }, revision: 4,
          proposals: [pending], approvals: [], running: null, interrupted: false } } satisfies SnapshotItem;
      })() } });
    }
    await receive(goalAction('C0DIR', 'U0AAA', actionId, button.value));
    if (actionId === SLACK_GOAL_APPROVE) {
      expect(input.submit).not.toHaveBeenCalled();
      const create = client.postThreadMessage.mock.calls[0]![2]!.flatMap((block) => block.type === 'actions' ? block.elements : [])
        .find((element) => element.type === 'button' && element.text.text === 'Create issue');
      if (create?.type !== 'button' || create.action_id === undefined || create.value === undefined) throw new Error('Expected a create-issue button');
      await receive(goalAction('C0DIR', 'U0BBB', create.action_id, create.value, 'parent'));
      expect(input.submit).not.toHaveBeenCalled();
      await receive(goalAction('C0DIR', 'U0AAA', create.action_id, create.value, 'parent'));
    }
    expect(input.open).toHaveBeenCalledWith(expect.objectContaining({ conversationId: id, assignment: { kind: 'daemon' } }), expect.any(Object));
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command:
      actionId === SLACK_GOAL_APPROVE ? { kind: 'approve_summary', proposalId: pending.proposalId, revision: 4, conversationId: id, requirePending: true, createIssue: true } : { kind: actionId === SLACK_GOAL_VERIFY_QUINT ? 'verify_summary_quint' : 'dismiss_summary', proposalId: pending.proposalId, revision: 4, conversationId: id } }));
    expect(managerPort.receiveAction).not.toHaveBeenCalled();
    expect(managerPort.receive).not.toHaveBeenCalled();
  } finally { await ports.close(); }
});

it('routes a director proposal Issue choice in its thread even without an inquiry binding', async () => {
  const { client, options } = directorFixture();
  const ports = await createDaemonSlackPorts({ ...options, repositories: [] });
  try {
    const value = JSON.stringify({ conversationId: conversationId({ kind: 'daemon' }), proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4 });
    await client.start.mock.calls[0]![0](goalAction('C0DIR', 'U0AAA', 'takt_goal_issue_skip', value, 'parent'));
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: { kind: 'approve_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: conversationId({ kind: 'daemon' }), requirePending: true, createIssue: false } }));
  } finally { await ports.close(); }
});

it('keeps manager proposal buttons on the manager route when it shares the director channel', async () => {
  const { client, options } = directorFixture();
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  doubles.port.mockReturnValue(managerPort);
  const ports = await createDaemonSlackPorts({ ...options,
    repositories: [{ ...options.repositories[0]!, channelId: 'C0DIR' }] });
  try {
    const value = JSON.stringify({ conversationId: conversationId({ kind: 'repository', repositoryDirectory: '/repo' }), revision: 4 });
    const receive = client.start.mock.calls[0]![0];
    await receive(goalAction('C0DIR', 'U0AAA', SLACK_GOAL_APPROVE, value, 'manager-parent'));
    expect(managerPort.receiveAction).not.toHaveBeenCalled();
    await receive(goalAction('C0DIR', 'U0BBB', SLACK_GOAL_APPROVE, value, 'manager-parent'));
    expect(managerPort.receiveAction).toHaveBeenCalledExactlyOnceWith(
      { teamId: 'T1', channelId: 'C0DIR', userId: 'U0BBB', parentTs: 'manager-parent' }, SLACK_GOAL_APPROVE, value, expect.any(String));
    expect(input.submit).not.toHaveBeenCalled();
  } finally { await ports.close(); }
});

it('ignores a director proposal button outside the configured director channel', async () => {
  const { client, options } = directorFixture();
  const ports = await createDaemonSlackPorts({ ...options, repositories: [] });
  try {
    await client.start.mock.calls[0]![0](goalAction('C0OTHER', 'U0AAA', SLACK_GOAL_APPROVE,
      JSON.stringify({ conversationId: conversationId({ kind: 'daemon' }), revision: 4 }), 'parent'));
    expect(input.open).not.toHaveBeenCalled();
    expect(input.submit).not.toHaveBeenCalled();
  } finally { await ports.close(); }
});

it('routes a director inquiry button only for the configured director user', async () => {
  const { client, options } = directorFixture();
  const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/repo' };
  const question = createInquiry({ body: 'Which format?', options: ['CSV'] });
  vi.mocked(input.open).mockImplementation(async () => ({ attachmentId: 'question', read: {
    transferId: 'read', conversationId: conversationId({ kind: 'daemon' }), revision: 0, stateSequence: 0,
    operationId: null, mode: 'initial', complete: vi.fn(), cancel: vi.fn(),
    items: (async function* () { yield { kind: 'inquiry' as const, inquiry: { target, question } }; })(),
  } }));
  const ports = await createDaemonSlackPorts({ ...options, repositories: [] });
  try {
    await ports.delivery.deliver(conversationId({ kind: 'daemon' }), { kind: 'inquiry', target, question }, { revision: 0, stateSequence: 0, operationId: null });
    expect(client.postMessage).toHaveBeenCalledOnce();
    const receive = client.start.mock.calls[0]![0];
    const body = { type: 'block_actions', team: { id: 'T1' }, channel: { id: 'C0DIR' },
      container: { type: 'message', channel_id: 'C0DIR', message_ts: 'posted' }, message: { ts: 'posted' },
      actions: [{ type: 'button', action_id: 'takt_inquiry_answer_option_0', value: 'option_0' }] };
    await receive({ type: 'interactive', body: { ...body, user: { id: 'U0BBB' } } });
    expect(input.submit).not.toHaveBeenCalled();
    await receive({ type: 'interactive', body: { ...body, user: { id: 'U0AAA' } } });
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: {
      kind: 'answer_question', target, questionId: question.id, answer: { text: 'CSV' }, source: 'slack',
    } }));
  } finally { await ports.close(); }
});

it('shares the connection while routing director and manager messages through their own authorization', async () => {
  const { client, factory, options } = directorFixture();
  const managerChannelId = 'C0123';
  const managerAllowedUserIds = ['U0BBB'];
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  doubles.port.mockReturnValue(managerPort);
  const repositories = options.repositories.map((repository) => ({ ...repository, channelId: managerChannelId }));
  const ports = await createDaemonSlackPorts({ ...options, repositories, managerAllowedUserIds });
  try {
    expect(ports.listening).toBe(true);
    const receive = client.start.mock.calls[0]![0];
    await receive(message({ channel: 'C0DIR', user: 'U0BBB' }));
    expect(input.open).not.toHaveBeenCalled();
    await receive(message({ channel: 'C0DIR' }));
    expect(input.open).toHaveBeenCalledWith(expect.objectContaining({ assignment: { kind: 'daemon' } }), expect.any(Object));
    expect(managerPort.receive).not.toHaveBeenCalled();
    await receive(message({ channel: 'C0123', user: 'U0AAA' }));
    expect(managerPort.receive).not.toHaveBeenCalled();
    await receive(message({ channel: 'C0123', user: 'U0BBB' }));
    expect(managerPort.receive).toHaveBeenCalledOnce();
    expect(input.submit).toHaveBeenCalledOnce();
    expect(factory).toHaveBeenCalledOnce();
    ports.stopAccepting();
    await receive(message({ channel: 'C0DIR' }));
    expect(input.submit).toHaveBeenCalledOnce();
  } finally { await ports.close(); }
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('director-attachment');
  expect(managerPort.close).toHaveBeenCalledOnce();
  expect(client.close).toHaveBeenCalledOnce();
});

it('connects and posts director notifications without registering a manager or scanning its inquiries', async () => {
  const { client, options } = directorFixture();
  const ports = await createDaemonSlackPorts({ ...options, repositories: [] });
  try {
    await ports.notifications.deliver([{ id: 'notice', message: 'Decision required' }]);
    expect(client.postMessage).toHaveBeenCalledWith('C0DIR', expect.stringContaining('Decision required'), expect.any(Array));
    expect(doubles.port).not.toHaveBeenCalled();
  } finally { await ports.close(); }
});

it.each([1, 2])('keeps director notifications enabled with %i managers sharing its channel', async (count) => {
  const { client, factory, options } = directorFixture();
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  doubles.port.mockReturnValue(managerPort);
  const ports = await createDaemonSlackPorts({ ...options, repositories: ['/repo', '/other'].slice(0, count).map((repositoryDirectory) => ({ ...options.repositories[0]!, repositoryDirectory, channelId: 'C0DIR' })) });
  try {
    expect(ports.listening).toBe(true);
    expect(factory).toHaveBeenCalledOnce();
    expect(doubles.port).toHaveBeenCalledTimes(count === 1 ? 1 : 0);
    await ports.notifications.deliver([{ id: 'merge', message: 'Merge approval required' }, { id: 'inquiry', message: 'Answer required' }]);
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR', expect.stringContaining('Merge approval required'), expect.any(Array));
    expect(client.postMessage.mock.calls[0]![1]).toContain('Answer required');
    await client.start.mock.calls[0]![0](message({ channel: 'C0DIR' }));
    expect(input.submit).toHaveBeenCalledOnce();
    expect(managerPort.receive).not.toHaveBeenCalled();
  } finally { await ports.close(); }
  expect(client.close).toHaveBeenCalledOnce();
  expect(managerPort.close).toHaveBeenCalledTimes(count === 1 ? 1 : 0);
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('director-attachment');
});

it.each([undefined, '1700000000.000000'])('routes shared-channel speech with parent %s only to director and posts its result to the channel', async (threadTs) => {
  const { client, options } = directorFixture();
  const managerChannelId = 'C0DIR';
  const managerAllowedUserIds = ['U0AAA', 'U0BBB'];
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  doubles.port.mockReturnValue(managerPort);
  const repositories = options.repositories.map((repository) => ({ ...repository, channelId: managerChannelId }));
  const ports = await createDaemonSlackPorts({ ...options, repositories, managerAllowedUserIds });
  try {
    const receive = client.start.mock.calls[0]![0];
    await receive(message({ channel: 'C0DIR', user: 'U0BBB', text: 'G をマージして' }));
    expect(input.open).not.toHaveBeenCalled();
    expect(input.submit).not.toHaveBeenCalled();
    expect(managerPort.receive).not.toHaveBeenCalled();
    expect(client.postThreadMessage).not.toHaveBeenCalled();
    await receive(message({ channel: 'C0DIR', text: 'マージ待ちは？', thread_ts: threadTs }));
    expect(input.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assignment: { kind: 'daemon' } }), expect.any(Object));
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      attachmentId: 'director-attachment', command: { kind: 'message', text: 'マージ待ちは？' },
    }));
    const delivery = vi.mocked(input.open).mock.calls[0]![1];
    await delivery.deliver(vi.mocked(input.open).mock.calls[0]![0].conversationId, { kind: 'result', operationId: 'director-operation',
      result: { kind: 'reply', message: '確認待ちです' } }, { revision: 1, stateSequence: 1, operationId: 'director-operation' });
    expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(
      { channelId: 'C0DIR', parentTs: threadTs ?? '1700000000.000001' },
      expect.stringContaining(getLabel('director.slackAcceptance', 'en', { id: 'director-operation' })), expect.any(Array));
    const heading = getLabel('director.slackStatuses.result', 'en');
    const hint = getLabel('director.slackProposalHint', 'en');
    expect(client.postMessage).toHaveBeenCalledExactlyOnceWith('C0DIR',
      [heading, '確認待ちです', hint].join('\n\n'), expect.arrayContaining([{ type: 'markdown', text: '確認待ちです' }]));
    expect(managerPort.receive).not.toHaveBeenCalled();
    ports.stopAccepting();
    await receive(message({ channel: 'C0DIR' }));
    expect(input.submit).toHaveBeenCalledOnce();
  } finally { await ports.close(); }
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('director-attachment');
});

it.each(['1700000000.000001', '1700000000.000002'])('routes identical shared-channel text according to the binding of parent %s', async (parentTs) => {
  const { client, options } = directorFixture();
  const managerChannelId = 'C0DIR';
  const managerAllowedUserIds = ['U0AAA'];
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  managerPort.isInquiryThread.mockImplementation(async (channel: string, parent: string) => channel === 'C0DIR' && parent === '1700000000.000001');
  doubles.port.mockReturnValue(managerPort);
  const repositories = options.repositories.map((repository) => ({ ...repository, channelId: managerChannelId }));
  const ports = await createDaemonSlackPorts({ ...options, repositories, managerAllowedUserIds });
  try {
    await client.start.mock.calls[0]![0](message({ channel: 'C0DIR', thread_ts: parentTs, ts: '1700000000.000100', text: '幅 80 で問題なし' }));
    expect(managerPort.isInquiryThread).toHaveBeenCalledExactlyOnceWith('C0DIR', parentTs);
    if (parentTs === '1700000000.000001') {
      expect(managerPort.receive).toHaveBeenCalledExactlyOnceWith({ teamId: 'T1', channelId: 'C0DIR', userId: 'U0AAA', parentTs }, '幅 80 で問題なし', expect.any(String));
      expect(input.open).not.toHaveBeenCalled();
      expect(input.submit).not.toHaveBeenCalled();
    } else {
      expect(managerPort.receive).not.toHaveBeenCalled();
      expect(input.open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assignment: { kind: 'daemon' } }), expect.any(Object));
      expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: { kind: 'message', text: '幅 80 で問題なし' } }));
    }
  } finally { await ports.close(); }
});

it.each(['U0AAA', 'U0BBB'])('applies only manager authorization to a bound shared-channel reply from %s', async (user) => {
  const { client, options } = directorFixture();
  const managerChannelId = 'C0DIR';
  const managerAllowedUserIds = ['U0BBB'];
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  managerPort.isInquiryThread.mockResolvedValue(true);
  doubles.port.mockReturnValue(managerPort);
  const repositories = options.repositories.map((repository) => ({ ...repository, channelId: managerChannelId }));
  const ports = await createDaemonSlackPorts({ ...options, repositories, managerAllowedUserIds });
  try {
    await client.start.mock.calls[0]![0](message({ channel: 'C0DIR', user, thread_ts: '1700000000.000001', text: '幅 80 で問題なし' }));
    expect(managerPort.receive).toHaveBeenCalledTimes(user === 'U0BBB' ? 1 : 0);
    expect(input.open).not.toHaveBeenCalled();
    expect(input.submit).not.toHaveBeenCalled();
    expect(client.postThreadMessage).not.toHaveBeenCalled();
  } finally { await ports.close(); }
});

it.each(['U0AAA', 'U0BBB'])('uses the manager allowlist for shared-channel buttons allowing %s', async (allowedUser) => {
  const { client, options } = directorFixture();
  const managerChannelId = 'C0DIR';
  const managerAllowedUserIds = [allowedUser];
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  doubles.port.mockReturnValue(managerPort);
  const repositories = options.repositories.map((repository) => ({ ...repository, channelId: managerChannelId }));
  const ports = await createDaemonSlackPorts({ ...options, repositories, managerAllowedUserIds });
  try {
    for (const userId of ['U0AAA', 'U0BBB']) await client.start.mock.calls[0]![0]({ type: 'interactive', body: {
      type: 'block_actions', team: { id: 'T1' }, channel: { id: 'C0DIR' }, user: { id: userId }, trigger_id: 'trigger',
      container: { type: 'message', channel_id: 'C0DIR', message_ts: '1700000000.000001' },
      message: { ts: '1700000000.000001', text: 'マージ待ちは？' },
      actions: [{ type: 'button', action_id: 'action', value: 'choice' }],
    } });
    expect(managerPort.receiveAction).toHaveBeenCalledExactlyOnceWith(
      { teamId: 'T1', channelId: 'C0DIR', userId: allowedUser, parentTs: '1700000000.000001' }, 'action', 'choice', expect.any(String));
    expect(input.open).not.toHaveBeenCalled();
    expect(managerPort.receive).not.toHaveBeenCalled();
  } finally { await ports.close(); }
});

it('does not deliver director notifications or receive director speech without director configuration', async () => {
  const { client, options } = directorFixture();
  const managerPort = { ...mockPort(vi.fn()), stopAccepting: vi.fn(), close: vi.fn() };
  doubles.port.mockReturnValue(managerPort);
  const ports = await createDaemonSlackPorts({ ...options, director: undefined });
  try {
    await ports.notifications.deliver([{ id: 'notice', message: 'Decision required' }]);
    await client.start.mock.calls[0]![0](message({ channel: 'C0DIR' }));
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(input.open).not.toHaveBeenCalled();
    expect(managerPort.receive).not.toHaveBeenCalled();
  } finally { await ports.close(); }
});

it.each(['missing tokens', 'connection failure'] as const)('does not enable director Slack after %s', async (failure) => {
  const { client, factory, options } = directorFixture();
  if (failure === 'connection failure') client.start.mockRejectedValueOnce(new Error('xapp-secret xoxb-secret'));
  const ports = await createDaemonSlackPorts({ ...options, repositories: [], tokens: failure === 'missing tokens' ? undefined : options.tokens });
  try {
    expect(ports.listening).toBe(false);
    await ports.notifications.deliver([{ id: 'notice', message: 'Decision required' }]);
    expect(client.postMessage).not.toHaveBeenCalled();
    expect(input.open).not.toHaveBeenCalled();
    if (failure === 'missing tokens') expect(factory).not.toHaveBeenCalled();
    else {
      await client.start.mock.calls[0]![0](message({ channel: 'C0DIR' }));
      expect(input.open).not.toHaveBeenCalled();
      expect(client.close).toHaveBeenCalledOnce();
    }
    for (const args of doubles.error.mock.calls) {
      for (const secret of ['xapp-secret', 'xoxb-secret']) expect(JSON.stringify(args)).not.toContain(secret);
    }
  } finally { await ports.close(); }
});

it('closes Slack startup on cancellation without waiting for the connection promise', async () => {
  const { client, options } = directorFixture();
  const controller = new AbortController();
  let releaseStart!: () => void;
  let signalEntered!: () => void;
  const starting = new Promise<void>((resolve) => { releaseStart = resolve; });
  const entered = new Promise<void>((resolve) => { signalEntered = resolve; });
  client.start.mockImplementationOnce(async () => { signalEntered(); await starting; });
  const pending = createDaemonSlackPorts({ ...options, repositories: [], signal: controller.signal });
  await entered;
  controller.abort();
  const ports = await pending;
  expect(ports.listening).toBe(false);
  expect(client.stopAccepting).toHaveBeenCalled();
  expect(client.close).toHaveBeenCalledOnce();
  releaseStart();
  await ports.close();
  expect(client.close).toHaveBeenCalledOnce();
});

it('keeps stable request identity across repeated delivery of the same Slack event', async () => {
  const receive = vi.fn();
  const ports = new Map([['C0123', { allowedUserIds: ['U0AAA'], port: mockPort(receive) }]]);
  const event = message();
  await dispatchSlackEvent(event, ports);
  await dispatchSlackEvent(event, ports);
  expect(receive.mock.calls[0]![2]).toBe(receive.mock.calls[1]![2]);
  expect(receive.mock.calls[0]![2]).toMatch(/^[a-f0-9]{64}$/);
});
