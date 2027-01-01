import { goalRecord } from './helpers/goal-fixtures.js';
import { beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { ManagerAssignment } from '../features/manager/startupResolution.js';
import { createSlackConversationPort, SLACK_GOAL_APPROVE, SLACK_GOAL_VERIFY_QUINT } from '../features/manager/slackConversationPort.js';
import { parseSlackGoalProposal } from '../features/manager/slackGoalProposal.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationError } from '../features/manager/conversationErrors.js';
import type { ConversationDelivery, ConversationInput, SnapshotRead, SnapshotItem } from '../features/manager/conversationPort.js';
import type { SlackClient, SlackDeliveryResult } from '../infra/slack/client.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { conversationRecord } from './helpers/conversation-fixtures.js';
import { getLabel } from '../shared/i18n/index.js';
import { deferred } from './helpers/controlledDaemon.js';

const inquiries = vi.hoisted(() => ({ find: vi.fn(), question: vi.fn(), save: vi.fn() }));
vi.mock('../shared/i18n/index.js', () => ({ getLabel: vi.fn((key: string) => key) }));
vi.mock('../infra/slack/inquiryBindings.js', async (original) => ({ ...await original<typeof import('../infra/slack/inquiryBindings.js')>(),
  SlackInquiryBindings: class { find = inquiries.find; question = inquiries.question; save = inquiries.save; } }));
beforeEach(() => {
  for (const mock of Object.values(inquiries)) mock.mockReset();
  vi.mocked(getLabel).mockImplementation((key: string) => key);
});
const endpoint = { teamId: 'T1', channelId: 'C0123', userId: 'U0AAA', parentTs: '1700000000.000001' };
function fixture(language: 'ja' | 'en' = 'ja') {
  const input: ConversationInput = { prepareImage: vi.fn<ConversationInput['prepareImage']>().mockRejectedValue(new Error('Images are not supported by Slack')), open: vi.fn(), submit: vi.fn(), snapshot: vi.fn(), detach: vi.fn() };
  const client: SlackClient = { start: vi.fn(), postMessage: vi.fn().mockResolvedValue({ kind: 'delivered', parentTs: endpoint.parentTs }),
    updateMessage: vi.fn<SlackClient['updateMessage']>().mockResolvedValue({ kind: 'delivered' }), postThreadMessage: vi.fn().mockResolvedValue({ kind: 'delivered' }), stopAccepting: vi.fn(), close: vi.fn() };
  const resolveAssignment = vi.fn<() => Promise<ManagerAssignment>>(async () => ({ kind: 'repository', repositoryDirectory: '/canonical', repositoryDirectories: ['/canonical'] }));
  const port = createSlackConversationPort({ repositoryDirectory: '/canonical', configDirectory: '/config', resolveAssignment, channelId: 'C0123', input, client, language });
  return { input, client, port, resolveAssignment };
}
function read(items: SnapshotItem[] = []): SnapshotRead {
  return { transferId: 'read', conversationId: 'conversation', revision: 0, stateSequence: 0, operationId: null,
    mode: 'initial', items: (async function* () { yield* items; })(), complete: vi.fn(), cancel: vi.fn() };
}
it.each(['reply', 'notice', 'error'] as const)('posts the original %s in a MarkdownBlock and fallback text without changing conversation output', async (kind) => {
  const { port, input, client } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  await port.receive(endpoint, '確認してください');
  vi.mocked(client.postThreadMessage).mockClear();
  const record = conversationRecord('/canonical');
  const message = '## 結果\n**競合の中身**: [PR](https://example.test/pr)\n`**保存する文字**`\n**/*.ts\n\n**/*.js\n説明 ```md\n**x**\n```\n<https://example.test|手順 > 詳細>';
  const result = kind === 'error' ? { kind, code: 'operation_failed', message } : { kind, message };
  const output = { kind: 'result' as const, operationId: 'operation', result };
  const before = structuredClone(output);
  try {
    expect(await port.delivery.deliver(record.id, output, { revision: record.revision, stateSequence: 1, operationId: 'operation' }))
      .toEqual({ kind: 'delivered' });
    expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(endpoint, message, [{ type: 'markdown', text: message }]);
    expect(output).toEqual(before);
  } finally { await port.close(); }
});

it.each([
  { length: 11_999, markdown: true },
  { length: 12_000, markdown: true },
  { length: 12_001, markdown: false },
  { length: 24_001, markdown: false },
  { length: 40_001, markdown: false },
  { length: 12_000, markdown: false, mention: '<@U012AB3CD>' },
])('posts a $length-character reply exactly once (markdown=$markdown)', async ({ length, markdown, mention = '' }) => {
  const { port, input, client } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  await port.receive(endpoint, '長い返事をください');
  const post = vi.mocked(client.postThreadMessage);
  post.mockClear();
  const record = conversationRecord('/canonical');
  const opening = '```ts\n';
  const closing = '\n```';
  const message = opening + 'あ'.repeat(length - opening.length - mention.length - closing.length) + mention + closing;
  const text = message.replace('<@U012AB3CD>', '&lt;@U012AB3CD>');
  const output = { kind: 'result' as const, operationId: 'operation', result: { kind: 'reply' as const, message } };
  const before = structuredClone(output);
  try {
    expect(await port.delivery.deliver(record.id, output, { revision: record.revision, stateSequence: 1, operationId: 'operation' }))
      .toEqual({ kind: 'delivered' });
    const blocks = markdown ? [{ type: 'markdown', text }] : undefined;
    expect(post).toHaveBeenCalledExactlyOnceWith(endpoint, text, blocks);
    expect(output).toEqual(before);
  } finally { await port.close(); }
});

it('redacts a long PR body command before formatting the thread reply', async () => {
  const { port, input, client } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  try {
    await port.receive(endpoint, 'check status');
    vi.mocked(client.postThreadMessage).mockClear();
    const record = conversationRecord('/canonical');
    const message = 'Command failed: gh pr create --body ' + 'private draft '.repeat(1000);
    await port.delivery.deliver(record.id,
      { kind: 'result', operationId: 'operation', result: { kind: 'error', code: 'operation_failed', message } },
      { revision: record.revision, stateSequence: 1, operationId: 'operation' });
    const redaction = getLabel('manager.slack.failureDetailOmitted', 'ja');
    expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(endpoint, redaction,
      [{ type: 'markdown', text: redaction }]);
  } finally { await port.close(); }
});

it.each(['ja', 'en'] as const)('posts labeled repository and optional branches with registration buttons in %s', async (lang) => {
  const labels = await vi.importActual<typeof import('../shared/i18n/index.js')>('../shared/i18n/index.js');
  vi.mocked(getLabel).mockImplementation(labels.getLabel);
  const { port, input, client } = fixture(lang);
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  await port.receive(endpoint, '/make-goal');
  const record = conversationRecord('/canonical');
  const specifications = { gherkin: 'Feature: CSV\n  Scenario: Export', quint: 'module csv {}\n```\nRemaining specification', alloy: 'sig CSV {}\n`````\nRemaining specification' };
  const pending = { ...(record.proposals[0] ?? null)!, repositoryDirectory: '/workspace/selected-repository',
    summary: { ...(record.proposals[0] ?? null)!.summary, specifications } };
  try {
    for (const [index, branches] of [{}, { startBranch: 'release' }, { integrationBranch: 'main' }, { startBranch: 'release', integrationBranch: 'main' }].entries()) {
      const firstMessage = vi.mocked(client.postThreadMessage).mock.calls.length;
      const revision = record.revision + index;
      await port.delivery.deliver(record.id, { kind: 'pending', state: { conversationId: record.id, assignment: record.assignment,
        revision, proposals: [{ ...pending, revision, summary: { ...pending.summary, ...branches } }],
        approvals: [], running: null, interrupted: false } },
      { revision, stateSequence: index + 1, operationId: 'operation' });
      const messages = vi.mocked(client.postThreadMessage).mock.calls.slice(firstMessage);
      const text = messages.map(([, text]) => text).join('\n');
      const blocks = messages.flatMap(([, , blocks]) => blocks ?? []);
      expect(text).toContain(lang === 'ja' ? 'リポジトリ: /workspace/selected-repository' : 'Repository: /workspace/selected-repository');
      expect(text).toContain(`${getLabel('manager.summary.objective', lang)}:\n${pending.summary.objective}`);
      for (const field of ['startBranch', 'integrationBranch'] as const) {
        const label = getLabel(`manager.summary.${field}`, lang);
        if (branches[field] === undefined) expect(text).not.toContain(label);
        else expect(text).toContain(`${label}: ${branches[field]}`);
      }
      for (const [notation, code] of Object.entries(specifications)) {
        const fence = '`'.repeat(notation === 'gherkin' ? 3 : notation === 'quint' ? 4 : 6);
        expect(text).toContain(`${fence}${notation}\n${code}\n${fence}`);
      }
      expect(text).not.toContain(getLabel('manager.summary.dismissHint', lang));
      expect(blocks).toContainEqual(expect.objectContaining({ type: 'actions', elements: [
        expect.objectContaining({ action_id: SLACK_GOAL_APPROVE, text: { type: 'plain_text', text: lang === 'ja' ? '登録する' : 'Register goal' } }),
        expect.objectContaining({ action_id: SLACK_GOAL_VERIFY_QUINT }),
        expect.objectContaining({ text: { type: 'plain_text', text: lang === 'ja' ? '登録せずに会話に戻る' : 'Return to conversation without registering' } }),
      ] }));
    }
  } finally { await port.close(); }
});
it.each(['success', 'failure', 'interrupted', 'stale_summary'] as const)(
  'posts a revised proposal only after successful Quint verification (%s)', async (outcome) => {
    const { port, input, client } = fixture();
    vi.mocked(input.open).mockResolvedValue({ attachmentId: 'verification', read: read() });
    vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
    const record = conversationRecord('/canonical');
    const original = record.proposals[0]!;
    const revised = { ...original, revision: original.revision + 1,
      summary: { ...original.summary, specifications: { quint: 'module Verified {}' } } };
    const pending = outcome === 'success' || outcome === 'stale_summary' ? revised : original;
    const reply = outcome === 'interrupted' || outcome === 'stale_summary'
      ? { kind: 'error' as const, code: outcome, message: 'Unable to verify the displayed revision' }
      : { kind: 'reply' as const, message: outcome === 'success' ? 'Model verified' : 'Model check failed' };
    try {
      await port.receiveAction(endpoint, SLACK_GOAL_VERIFY_QUINT, JSON.stringify({ conversationId: record.id, proposalId: original.proposalId, revision: original.revision }));
      expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: {
        kind: 'verify_summary_quint', proposalId: original.proposalId, revision: original.revision, conversationId: record.id,
      } }));
      const post = vi.mocked(client.postThreadMessage);
      post.mockClear();
      const delivery = vi.mocked(input.open).mock.calls[0]![1];
      const state = { conversationId: record.id, assignment: record.assignment, revision: pending.revision, proposals: [pending],
        approvals: [], running: null, interrupted: outcome === 'interrupted' };
      const version = { revision: pending.revision, stateSequence: 1, operationId: 'operation' };
      await Promise.all([
        delivery.deliver(record.id, { kind: 'pending', state }, version),
        delivery.deliver(record.id, { kind: 'result', result: reply, operationId: 'operation' }, { ...version, stateSequence: 2 }),
      ]);
      expect(input.detach).toHaveBeenCalledWith('verification');
      expect(post.mock.calls.map(([thread]) => thread)).toEqual(outcome === 'success' ? [endpoint, endpoint] : [endpoint]);
      expect(post.mock.calls.at(-1)?.[1]).toBe(reply.message);
      if (outcome !== 'success') return;

      const [firstPost] = post.mock.calls;
      expect(firstPost?.[1]).toContain('module Verified {}');
      const actions = firstPost?.[2]?.find(block => block.type === 'actions');
      const approve = actions?.type === 'actions' && actions.elements.find(el => el.type === 'button' && el.action_id === SLACK_GOAL_APPROVE);
      if (!approve || approve.type !== 'button' || approve.value === undefined) throw new Error('Missing revised approval button');
      vi.mocked(input.open).mockResolvedValueOnce({ attachmentId: 'issue-confirmation', read: read([{ kind: 'state', state }]) });
      await port.receiveAction(endpoint, SLACK_GOAL_APPROVE, approve.value);
      expect(input.submit).toHaveBeenCalledOnce();
      expect(input.detach).toHaveBeenCalledWith('issue-confirmation');
      const confirmation = post.mock.calls.at(-1)?.[2]?.find((block) => block.type === 'actions');
      const create = confirmation?.type === 'actions' && confirmation.elements.find((element) =>
        element.type === 'button' && element.text.text === 'manager.summary.issueCreate');
      if (!create || create.type !== 'button' || create.action_id === undefined || create.value === undefined) {
        throw new Error('Missing Issue creation button');
      }
      vi.mocked(input.open).mockResolvedValueOnce({ attachmentId: 'approval', read: read() });
      vi.mocked(input.submit).mockResolvedValueOnce({ kind: 'accepted', operationId: 'approval' });
      await port.receiveAction(endpoint, create.action_id, create.value);
      expect(input.submit).toHaveBeenLastCalledWith(expect.objectContaining({ command: {
        kind: 'approve_summary', requirePending: true, createIssue: true, conversationId: record.id, proposalId: revised.proposalId, revision: revised.revision,
      } }));
      const goal = goalRecord();
      const approval = vi.mocked(input.open).mock.calls.at(-1)![1];
      await approval.deliver(record.id, { kind: 'result', result: { kind: 'goal_registered', goal }, operationId: 'approval' },
        { revision: revised.revision + 1, stateSequence: 3, operationId: 'approval' });
      expect(input.detach).toHaveBeenCalledWith('approval');
    } finally { await port.close(); }
  },
);

it('posts a new proposal once while two Issue confirmations await Slack', async () => {
  const { port, input, client } = fixture();
  const record = conversationRecord('/canonical');
  const pending = record.proposals[0]!;
  const state = { conversationId: record.id, assignment: record.assignment, revision: pending.revision,
    proposals: [pending], approvals: [], running: null, interrupted: false };
  const targets = new Map<string, ConversationDelivery>();
  const postStarted = deferred<void>();
  const releasePosts = deferred<void>();
  const post = vi.mocked(client.postThreadMessage);
  let questions = 0;
  post.mockImplementation(async (_thread, message) => {
    if (message === 'manager.summary.issueQuestion') {
      if (++questions === 2) postStarted.resolve();
      await releasePosts.promise;
    }
    return { kind: 'delivered' };
  });
  let attachments = 0;
  vi.mocked(input.open).mockImplementation(async (_request, delivery) => {
    const attachmentId = String(++attachments);
    targets.set(attachmentId, delivery);
    return { attachmentId, read: read([{ kind: 'state', state }]) };
  });
  vi.mocked(input.detach).mockImplementation((attachmentId) => { targets.delete(attachmentId); });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'next-proposal' });
  const value = JSON.stringify({ conversationId: record.id, proposalId: pending.proposalId, revision: pending.revision });
  const confirms = [port.receiveAction(endpoint, SLACK_GOAL_APPROVE, value), port.receiveAction(endpoint, SLACK_GOAL_APPROVE, value)];
  try {
    await postStarted.promise;
    await port.receive(endpoint, '/make-goal');
    const updated = { ...pending, revision: pending.revision + 1, summary: { ...pending.summary, objective: 'New proposal' } };
    await Promise.all([...targets.values()].map((delivery) => delivery.deliver(record.id,
      { kind: 'pending', state: { ...state, revision: updated.revision, proposals: [updated] } },
      { revision: updated.revision, stateSequence: 1, operationId: 'next-proposal' })));
    const proposals = post.mock.calls.filter(([, message]) => message.includes(updated.summary.objective));
    expect(proposals).toHaveLength(1);
    expect(targets.size).toBe(1);
    expect(input.submit).toHaveBeenCalledOnce();
  } finally {
    releasePosts.resolve();
    await Promise.all(confirms);
    await port.close();
  }
});

it.each(['ja', 'en'] as const)('posts explicit empty list items and preserves populated lists in %s', async (lang) => {
  const labels = await vi.importActual<typeof import('../shared/i18n/index.js')>('../shared/i18n/index.js');
  vi.mocked(getLabel).mockImplementation(labels.getLabel);
  const { port, input, client } = fixture(lang);
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  await port.receive(endpoint, '/make-goal');
  const record = conversationRecord('/canonical');
  const fields = ['outOfScope', 'acceptanceCriteria', 'constraints'] as const;
  try {
    for (const [index, empty] of [[], ['outOfScope'], ['acceptanceCriteria'], ['constraints'], [...fields]].entries()) {
      const revision = record.revision + index;
      const summary = { ...(record.proposals[0] ?? null)!.summary,
        outOfScope: empty.includes('outOfScope') ? [] : ['Notifications', 'Email'],
        acceptanceCriteria: empty.includes('acceptanceCriteria') ? [] : ['Export CSV'],
        constraints: empty.includes('constraints') ? [] : ['Use mocks'],
      };
      await port.delivery.deliver(record.id, { kind: 'pending', state: { conversationId: record.id, assignment: record.assignment,
        revision, proposals: [{ ...record.proposals[0]!, revision, summary }], approvals: [], running: null, interrupted: false } },
      { revision, stateSequence: index + 1, operationId: 'operation' });
      const [, text, blocks] = vi.mocked(client.postThreadMessage).mock.calls.at(-1)!;
      for (const field of fields) {
        const items = summary[field].length === 0 ? [lang === 'ja' ? 'なし' : 'None'] : summary[field];
        const section = `${getLabel(`manager.summary.${field}`, lang)}:\n${items.map((item) => `- ${item}`).join('\n')}`;
        expect(text).toContain(section);
        expect(blocks).toContainEqual({ type: 'section', text: { type: 'plain_text', text: section } });
      }
    }
  } finally { await port.close(); }
});
it.each(['invalid', '{}', '{"conversationId":"other","revision":4}', '{"conversationId":"other","revision":-1}'])('ignores an invalid or mismatched goal button value %s', async (value) => {
  const { port, input } = fixture();
  await port.receiveAction(endpoint, SLACK_GOAL_APPROVE, value);
  expect(input.open).not.toHaveBeenCalled();
  expect(input.submit).not.toHaveBeenCalled();
});
it('detaches the operation if the proposal cannot be posted', async () => {
  const { port, input, client } = fixture();
  let delivery!: ConversationDelivery;
  vi.mocked(input.open).mockImplementation(async (_open, value) => { delivery = value; return { attachmentId: 'attachment', read: read() }; });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  vi.mocked(client.postThreadMessage).mockResolvedValue({ kind: 'unavailable', reason: 'failed' });
  await port.receive(endpoint, '/make-goal');
  const record = conversationRecord('/canonical');
  await delivery.deliver(record.id, { kind: 'pending', state: { conversationId: record.id, assignment: record.assignment,
    revision: record.revision, proposals: [record.proposals[0]!], approvals: [], running: null, interrupted: false } },
  { revision: record.revision, stateSequence: 1, operationId: 'operation' });
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  await delivery.deliver(record.id, { kind: 'result', operationId: 'operation', result: { kind: 'reply', message: 'reply' } },
    { revision: record.revision, stateSequence: 1, operationId: 'operation' });
  expect(client.postThreadMessage).toHaveBeenCalledTimes(2);
  await port.close();
});
it('posts a proposal once when another Slack attachment receives the same update', async () => {
  const { port, input, client } = fixture();
  const deliveries: ConversationDelivery[] = [];
  vi.mocked(input.open).mockImplementation(async (_open, delivery) => {
    deliveries.push(delivery);
    return { attachmentId: `attachment-${deliveries.length}`, read: read() };
  });
  vi.mocked(input.submit).mockResolvedValueOnce({ kind: 'accepted', operationId: 'first' })
    .mockResolvedValueOnce({ kind: 'accepted', operationId: 'second' });
  await port.receive(endpoint, '/make-goal');
  await port.receive(endpoint, 'another turn');
  const record = conversationRecord('/canonical');
  const output = { kind: 'pending' as const, state: { conversationId: record.id, assignment: record.assignment,
    revision: record.revision, proposals: [record.proposals[0]!], approvals: [], running: null, interrupted: false } };
  const version = { revision: record.revision, stateSequence: 1, operationId: 'first' };
  await Promise.all(deliveries.map((delivery) => delivery.deliver(record.id, output, version)));
  expect(client.postThreadMessage).toHaveBeenCalledTimes(3);
  await port.close();
});

it.each(['matching', 'stale revision', 'different operation', 'different conversation', 'late pending'] as const)(
  'uses the completed turn to redisplay a saved Slack proposal (%s)', async (scenario) => {
    const { port, input, client } = fixture();
    vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
    vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
    const record = conversationRecord('/canonical');
    const earlier = record.proposals[0]!;
    const selected = { ...earlier, proposalId: randomUUID(), revision: earlier.revision + 1,
      summary: { ...earlier.summary, objective: 'Selected saved proposal' } };
    const { proposalId, revision } = selected;
    const state = { conversationId: record.id, assignment: record.assignment,
      revision, proposals: [earlier, selected], approvals: [], running: null, interrupted: false };
    const version = { revision, stateSequence: 1, operationId: 'operation' };
    const pending = { kind: 'pending' as const, state: scenario === 'different conversation'
      ? { ...state, conversationId: conversationId({ kind: 'repository', repositoryDirectory: '/other' }) } : state };
    const result = { kind: 'result' as const, operationId: 'operation',
      result: { kind: 'reply' as const, message: 'The saved proposal is ready.' },
      reopenProposal: { proposalId, revision: scenario === 'stale revision' ? revision - 1 : revision } };
    try {
      await port.receive(endpoint, '/make-goal');
      const post = vi.mocked(client.postThreadMessage);
      post.mockClear();
      const delivery = vi.mocked(input.open).mock.calls[0]![1];
      const running = { kind: 'message' as const, operationId: version.operationId, generation: 1 };
      await delivery.deliver(record.id, { kind: 'running', state: { ...state, running } }, version);
      const deliverPending = () => delivery.deliver(record.id, pending,
        { ...version, stateSequence: 2, operationId: scenario === 'different operation' ? 'earlier-operation' : version.operationId });
      if (scenario !== 'late pending') await deliverPending();
      const terminalVersion = { ...version, stateSequence: 3 };
      await delivery.deliver(record.id, result, terminalVersion);
      if (scenario === 'late pending') await deliverPending();
      await delivery.deliver(record.id, result, terminalVersion);

      expect(post.mock.calls.map(([thread]) => thread)).toEqual(scenario === 'matching' ? [endpoint, endpoint] : [endpoint]);
      expect(post.mock.calls.at(-1)?.[1]).toBe(result.result.message);
      if (scenario === 'matching') {
        const [, text, blocks] = post.mock.calls[0]!;
        expect(text).toContain(selected.summary.objective);
        expect(text).not.toContain(earlier.summary.objective);
        const actions = blocks?.find((block) => block.type === 'actions');
        const approve = actions?.type === 'actions' && actions.elements.find((element) =>
          element.type === 'button' && element.action_id === SLACK_GOAL_APPROVE);
        expect(approve && approve.type === 'button' && parseSlackGoalProposal(approve.value ?? '')).toEqual({
          conversationId: record.id, proposalId, revision,
        });
      }
      expect(input.submit).toHaveBeenCalledOnce();
      expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
    } finally { await port.close(); }
  },
);

it('resolves the current assignment and preserves Slack binding and speaker namespaces', async () => {
  const { port } = fixture();
  const resolved = await port.resolve(endpoint);
  expect(resolved.conversationId).toBe(conversationId({ kind: 'repository', repositoryDirectory: '/canonical' }));
  expect(resolved.binding).toEqual({ port: 'slack', key: '["T1","C0123","1700000000.000001"]',
    counterpart: { namespace: 'slack-thread', id: '["T1","C0123","1700000000.000001"]' } });
  expect(resolved.speaker).toEqual({ namespace: 'slack-user', id: '["T1","U0AAA"]' });
});
it('routes messages and standalone inquiry delivery and answers to the workspace created after startup', async () => {
  const { port, input, client, resolveAssignment } = fixture();
  const before = await port.resolve(endpoint);
  const workspace: ManagerAssignment = { kind: 'workspace', workspaceId: randomUUID(), name: 'workspace', repositoryDirectories: ['/canonical'] };
  resolveAssignment.mockResolvedValue(workspace);
  const id = conversationId(workspace);
  const target = { goalId: null, owner: { kind: 'workspace' as const, workspaceId: workspace.workspaceId } };
  const question = createInquiry({ body: 'Which option?' });
  vi.mocked(input.open).mockImplementation(async () => ({ attachmentId: randomUUID(), read: read([{ kind: 'inquiry', inquiry: { target, question } }]) }));
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: randomUUID() });
  await port.receive(endpoint, 'after workspace creation');
  expect(input.open).toHaveBeenCalledWith(expect.objectContaining({ conversationId: id, assignment: target.owner }), expect.any(Object));
  await port.delivery.deliver(before.conversationId, { kind: 'inquiry', target: { goalId: null, owner: { kind: 'repository', repositoryDirectory: '/canonical' } }, question },
    { revision: 0, stateSequence: 1, operationId: null });
  expect(client.postMessage).not.toHaveBeenCalled();
  await port.delivery.deliver(id, { kind: 'inquiry', target, question }, { revision: 0, stateSequence: 2, operationId: null });
  expect(client.postMessage).toHaveBeenCalledOnce();
  expect(inquiries.save).toHaveBeenCalledWith(expect.objectContaining({ target, questionId: question.id }));
  inquiries.find.mockReturnValue({ channelId: endpoint.channelId, parentTs: endpoint.parentTs, target, questionId: question.id });
  resolveAssignment.mockResolvedValue({ kind: 'repository', repositoryDirectory: '/canonical', repositoryDirectories: ['/canonical'] });
  await port.receive(endpoint, 'chosen option');
  expect(input.open).toHaveBeenLastCalledWith(expect.objectContaining({ conversationId: id, assignment: target.owner }), expect.any(Object));
  expect(input.submit).toHaveBeenLastCalledWith(expect.objectContaining({ command: { kind: 'answer_question', target,
    questionId: question.id, answer: { text: 'chosen option' }, source: 'slack' } }));
  await port.close();
});
it.each(['reply', 'notice'] as const)('delivers a %s result emitted before admission returns exactly once and detaches even on delivery failure', async (kind) => {
  const { port, input, client } = fixture();
  let delivery!: ConversationDelivery;
  vi.mocked(input.open).mockImplementation(async (_open, value) => { delivery = value; return { attachmentId: 'attachment', read: read() }; });
  const delivered: Promise<unknown>[] = [];
  vi.mocked(input.submit).mockImplementation(async () => {
    delivered.push(delivery.deliver(conversationId({ kind: 'repository', repositoryDirectory: '/canonical' }), { kind: 'result', operationId: 'operation', result: { kind, message: 'reply' } },
      { revision: 1, stateSequence: 1, operationId: 'operation' }));
    return { kind: 'accepted', operationId: 'operation' };
  });
  vi.mocked(client.postThreadMessage).mockResolvedValue({ kind: 'unavailable', reason: 'failed' });
  await port.receive(endpoint, 'hello');
  await Promise.all(delivered);
  await port.delivery.deliver(conversationId({ kind: 'repository', repositoryDirectory: '/canonical' }), { kind: 'result', operationId: 'operation', result: { kind: 'reply', message: 'duplicate' } },
    { revision: 1, stateSequence: 1, operationId: 'operation' });
  expect(client.postThreadMessage).toHaveBeenLastCalledWith(endpoint, 'reply', [{ type: 'markdown', text: 'reply' }]);
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
});
it.each(['failed', 'error'] as const)('posts the retained %s verification as the interrupted final result to the same thread', async (verdict) => {
  const { port, input, client } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  await port.receive(endpoint, '/verify');
  vi.mocked(client.postThreadMessage).mockClear();
  const id = conversationId({ kind: 'repository', repositoryDirectory: '/canonical' });
  const message = JSON.stringify({ verdict, runDirectory: '/canonical/.takt/runs/verify-test' });
  const output = { kind: 'result' as const, operationId: 'operation', result: { kind: 'error' as const, code: 'interrupted', message } };
  const version = { revision: 0, stateSequence: 1, operationId: 'operation' };
  await port.delivery.deliver('other-conversation', output, version);
  await port.delivery.deliver(id, output, { ...version, operationId: 'other-operation' });
  await port.delivery.deliver(id, { ...output, operationId: 'other-operation' }, { ...version, operationId: 'other-operation' });
  expect(client.postThreadMessage).not.toHaveBeenCalled();
  await port.delivery.deliver(id, output, version);
  expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(endpoint, message, [{ type: 'markdown', text: message }]);
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  await port.delivery.deliver(id, output, version);
  expect(client.postThreadMessage).toHaveBeenCalledOnce();
  await port.close();
});
it('delivers the interrupted verification result once to its originating Slack thread when several turns are attached', async () => {
  const { port, input, client } = fixture();
  const deliveries: ConversationDelivery[] = [];
  vi.mocked(input.open).mockImplementation(async (_open, delivery) => {
    deliveries.push(delivery);
    return { attachmentId: `attachment-${deliveries.length}`, read: read() };
  });
  vi.mocked(input.submit).mockResolvedValueOnce({ kind: 'accepted', operationId: 'first' });
  vi.mocked(input.submit).mockResolvedValueOnce({ kind: 'accepted', operationId: 'second' });
  await port.receive(endpoint, '/verify');
  await port.receive({ ...endpoint, parentTs: 'another-thread' }, '/verify');
  vi.mocked(client.postThreadMessage).mockClear();
  const id = conversationId({ kind: 'repository', repositoryDirectory: '/canonical' });
  await Promise.all(deliveries.map((delivery) => delivery.deliver(id,
    { kind: 'result', operationId: 'first', result: { kind: 'error', code: 'interrupted', message: 'retained verification result' } },
    { revision: 0, stateSequence: 1, operationId: 'first' })));
  expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(endpoint, 'retained verification result', [{ type: 'markdown', text: 'retained verification result' }]);
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment-1');
  await port.close();
  expect(input.detach).toHaveBeenCalledTimes(2);
});
it.each(['open', 'submit'] as const)('reports queue capacity rejection from %s without resubmitting the message', async (stage) => {
  const { port, input, client } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  if (stage === 'open') vi.mocked(input.open).mockRejectedValue(new ConversationError('queue_full'));
  else vi.mocked(input.submit).mockResolvedValue({ kind: 'error', code: 'queue_full', message: 'manager.conversation.queue_full' });
  await port.receive(endpoint, 'rejected');
  await port.close();
  expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(endpoint, 'manager.conversation.queue_full');
  expect(input.submit).toHaveBeenCalledTimes(stage === 'open' ? 0 : 1);
});
it.each(['resolve', 'open', 'submit'] as const)('posts a sanitized failure reason from %s without replaying the command', async (stage) => {
  const labels = await vi.importActual<typeof import('../shared/i18n/index.js')>('../shared/i18n/index.js');
  vi.mocked(getLabel).mockImplementation(labels.getLabel);
  const { port, input, client, resolveAssignment } = fixture();
  const error = new Error(`provider.transport: ECONNRESET\nsocket closed; api_\u001b[31mtoken\u001b[0m=slack-test-secret\u0007 ${'x'.repeat(2_000)}`);
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  if (stage === 'resolve') resolveAssignment.mockRejectedValue(error);
  else if (stage === 'open') vi.mocked(input.open).mockRejectedValue(error);
  else vi.mocked(input.submit).mockRejectedValue(error);

  try {
    await port.receive(endpoint, '確認してください');

    expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(endpoint, expect.any(String));
    const [, message] = vi.mocked(client.postThreadMessage).mock.calls[0]!;
    expect(message).toContain('provider.transport: ECONNRESET socket closed');
    expect(message).toContain('api_token=[REDACTED]');
    expect(message).not.toContain('slack-test-secret');
    expect(message).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
    expect(message.length).toBeLessThan(600);
    expect(resolveAssignment).toHaveBeenCalledOnce();
    expect(input.open).toHaveBeenCalledTimes(stage === 'resolve' ? 0 : 1);
    expect(input.submit).toHaveBeenCalledTimes(stage === 'submit' ? 1 : 0);
    if (stage === 'submit') expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
    else expect(input.detach).not.toHaveBeenCalled();
  } finally { await port.close(); }
});
it.each(['ja', 'en'] as const)('keeps a classified operation failure label unchanged in %s', async (language) => {
  const labels = await vi.importActual<typeof import('../shared/i18n/index.js')>('../shared/i18n/index.js');
  vi.mocked(getLabel).mockImplementation(labels.getLabel);
  const { port, input, client } = fixture(language);
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockRejectedValue(new ConversationError('operation_failed'));

  try {
    await port.receive(endpoint, '確認してください');

    expect(client.postThreadMessage).toHaveBeenCalledExactlyOnceWith(endpoint, labels.getLabel('manager.conversation.operation_failed', language));
    expect(input.submit).toHaveBeenCalledOnce();
    expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  } finally { await port.close(); }
});
it.each(['resolve', 'open', 'submit', 'rejected', 'result'] as const)('escapes failure mentions at the Slack %s boundary while preserving links', async (stage) => {
  const labels = await vi.importActual<typeof import('../shared/i18n/index.js')>('../shared/i18n/index.js');
  vi.mocked(getLabel).mockImplementation(labels.getLabel);
  const { port, input, client, resolveAssignment } = fixture('en');
  const reason = 'failed <@U012AB3CD> <!channel> <!here> <!everyone> <!subteam^S0123|team> <https://example.test/path?q=1&x=2|details>';
  const error = new Error(reason);
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  if (stage === 'resolve') resolveAssignment.mockRejectedValue(error);
  else if (stage === 'open') vi.mocked(input.open).mockRejectedValue(error);
  else if (stage === 'submit') vi.mocked(input.submit).mockRejectedValue(error);
  else if (stage === 'rejected') vi.mocked(input.submit).mockResolvedValue({ kind: 'error', code: 'operation_failed', message: reason });
  else vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });

  try {
    await port.receive(endpoint, 'check');
    if (stage === 'result') {
      vi.mocked(client.postThreadMessage).mockClear();
      await port.delivery.deliver(conversationId({ kind: 'repository', repositoryDirectory: '/canonical' }), {
        kind: 'result', operationId: 'operation', result: { kind: 'error', code: 'operation_failed', message: reason },
      }, { revision: 0, stateSequence: 1, operationId: 'operation' });
    }

    expect(client.postThreadMessage).toHaveBeenCalledOnce();
    const [, message, blocks] = vi.mocked(client.postThreadMessage).mock.calls[0]!;
    const sent = [message, ...(blocks ?? []).flatMap((block) => block.type === 'markdown' ? [block.text] : [])];
    for (const text of sent) {
      expect(text).not.toMatch(/<[@!]/u);
      expect(text).toContain('&lt;@U012AB3CD>');
      expect(text).toContain('&lt;!channel>');
      expect(text).toContain('<https://example.test/path?q=1&x=2|details>');
      expect(text.replace(/&lt;/gu, '<')).toContain(reason);
    }
    expect(input.submit).toHaveBeenCalledTimes(stage === 'resolve' || stage === 'open' ? 0 : 1);
  } finally { await port.close(); }
});
it('stops receiving and releases accepted attachments on close without posting notices', async () => {
  const { port, input, client } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  await port.receive(endpoint, 'hello');
  port.stopAccepting();
  await port.receive(endpoint, 'ignored');
  await port.delivery.deliver(conversationId({ kind: 'repository', repositoryDirectory: '/canonical' }), { kind: 'notice', id: 'notice', message: 'completed' }, { revision: 0, stateSequence: 0, operationId: null });
  await port.close();
  expect(input.submit).toHaveBeenCalledOnce();
  expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  expect(client.postThreadMessage).toHaveBeenCalledOnce();
});
it.each(['80', '/make-goal', 'make-goals export and history'])('turns inquiry reply %s into an answer command without requesting a proposal', async (text) => {
  const { port, input } = fixture();
  const question = createInquiry({ body: 'Width?' });
  const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/canonical' };
  inquiries.find.mockReturnValue({ channelId: endpoint.channelId, parentTs: endpoint.parentTs, questionId: question.id, target });
  vi.mocked(input.open).mockImplementation(async () => ({ attachmentId: 'read-attachment', read: read([{ kind: 'inquiry', inquiry: { target, question, objective: 'Goal' } }]) }));
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read([{ kind: 'inquiry', inquiry: { target, question, objective: 'Goal' } }]) });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  await port.receive(endpoint, text);
  expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: {
    kind: 'answer_question', target, questionId: question.id, answer: { text }, source: 'slack',
  } }));
  await port.close();
});

it.each([true, false])('identifies a saved inquiry thread without loading its current question, bound=%s', async (bound) => {
  const { port, input, client } = fixture();
  inquiries.find.mockReturnValue(bound ? { channelId: endpoint.channelId, parentTs: endpoint.parentTs,
    questionId: '550e8400-e29b-41d4-a716-446655440000', target: { goalId: null, owner: { kind: 'repository', repositoryDirectory: '/canonical' } } } : undefined);
  expect(await port.isInquiryThread(endpoint.channelId, endpoint.parentTs)).toBe(bound);
  expect(inquiries.find).toHaveBeenCalledExactlyOnceWith(endpoint.channelId, endpoint.parentTs);
  expect(input.open).not.toHaveBeenCalled();
  expect(inquiries.save).not.toHaveBeenCalled();
  expect(client.postMessage).not.toHaveBeenCalled();
});

it('rejects an unreadable inquiry binding without misrouting its answer as conversation', async () => {
  const { port, input } = fixture();
  inquiries.find.mockImplementation(() => { throw new Error('Unreadable binding'); });
  await expect(port.isInquiryThread(endpoint.channelId, endpoint.parentTs)).rejects.toThrow();
  await expect(port.receive(endpoint, '80')).rejects.toThrow();
  expect(input.submit).not.toHaveBeenCalled();
  await port.close();
});


it.each([
  { text: '  /make-goal  ', mode: 'single' },
  { text: 'make-goal export only', mode: 'single', comment: 'export only' },
  { text: 'make-goals', mode: 'batch' },
  { text: '/make-goals one per issue', mode: 'batch', comment: 'one per issue' },
] as const)('submits Manager proposal request $text as $mode from Slack', async ({ text, ...goalProposalRequest }) => {
  const { port, input } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  try {
    await port.receive(endpoint, text);
    expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      command: expect.objectContaining({ kind: 'message', requestProposal: true, goalProposalRequest }),
    }));
    const [{ command }] = vi.mocked(input.submit).mock.lastCall!;
    expect(command).toHaveProperty('goalProposalRequest', goalProposalRequest);
    expect(command.kind === 'message' && command.requestProposalBatch)
      .toBe(goalProposalRequest.mode === 'batch' ? true : undefined);
  } finally { await port.close(); }
});

const proposalInstruction = 'Create a goal proposal from this conversation.';
it.each(['hello', proposalInstruction, '> /make-goals one per issue', '/make-goals-extra export'])(
  'keeps %j as ordinary Manager conversation in Slack', async (text) => {
    const { port, input } = fixture();
    vi.mocked(getLabel).mockImplementation((key) => key === 'manager.goSummaryRequest' ? proposalInstruction : key);
    vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
    vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
    try {
      await port.receive(endpoint, text);
      expect(input.submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: { kind: 'message', text } }));
    } finally { await port.close(); }
  });

it.each([
  { firstDelivery: 'delivered', noticeDelivery: 'delivered', language: 'ja' },
  { firstDelivery: 'unavailable', noticeDelivery: 'delivered', language: 'ja' },
  { firstDelivery: 'unavailable', noticeDelivery: 'delivered', language: 'en' },
  { firstDelivery: 'unavailable', noticeDelivery: 'unavailable', language: 'ja' },
] as const)('waits for Slack proposal buttons before replying ($firstDelivery, $noticeDelivery, $language)', async ({ firstDelivery, noticeDelivery, language }) => {
  const labels = await vi.importActual<typeof import('../shared/i18n/index.js')>('../shared/i18n/index.js');
  vi.mocked(getLabel).mockImplementation(labels.getLabel);
  const { port, input, client } = fixture(language);
  const record = conversationRecord('/canonical');
  const [existing] = record.proposals;
  if (existing === undefined) throw new Error('Missing saved Manager proposal fixture');
  const state = { conversationId: record.id, assignment: record.assignment, revision: record.revision,
    proposals: [existing], approvals: [], running: null, interrupted: false };
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read([{ kind: 'state', state }]) });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'operation' });
  const drafts = ['Export the report', 'Search archived reports'].map((objective, index) => ({
    ...existing, proposalId: randomUUID(), revision: existing.revision + index + 1,
    summary: { ...existing.summary, objective },
  }));
  const revision = existing.revision + drafts.length;
  try {
    await port.receive(endpoint, '/make-goals');
    const post = vi.mocked(client.postThreadMessage);
    post.mockClear();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<SlackDeliveryResult>();
    const failure = { kind: 'unavailable', reason: 'failed to post the first draft' } as const;
    const noticeFailure = { kind: 'unavailable', reason: 'failed to post the notice' } as const;
    const deliveredResult = { kind: 'delivered' } as const;
    const notice = labels.getLabel('manager.slack.batchApprovalDeliveryFailed', language);
    expect(notice).toMatch(language === 'ja' ? /承認待ち.*表示できなかった/u : /awaiting approval.*could not display/u);
    post.mockImplementation(async (_thread, text) =>
      text === notice && noticeDelivery === 'unavailable' ? noticeFailure : deliveredResult);
    post.mockImplementationOnce(() => { firstStarted.resolve(); return releaseFirst.promise; });
    const delivery = vi.mocked(input.open).mock.calls[0]![1];
    const running = { ...state, running: { kind: 'message' as const, operationId: 'operation', generation: 1 } };
    await delivery.deliver(record.id, { kind: 'running', state: running }, { revision: state.revision, stateSequence: 1, operationId: 'operation' });
    const pending = { kind: 'pending' as const, state: { ...state, revision, proposals: [existing, ...drafts] } };
    const pendingVersion = { revision, stateSequence: 2, operationId: 'operation' };
    const pendingDelivery = delivery.deliver(record.id, pending, pendingVersion);
    await firstStarted.promise;
    const result = { kind: 'result' as const, operationId: 'operation', result: { kind: 'reply' as const, message: 'Completed' } };
    const resultVersion = { ...pendingVersion, stateSequence: 3 };
    const terminalDelivery = delivery.deliver(record.id, result, resultVersion);
    await Promise.resolve();
    const postsWhileBlocked = post.mock.calls.map(([, message]) => message);
    const detachedWhileBlocked = vi.mocked(input.detach).mock.calls.length;
    const duplicatePending = delivery.deliver(record.id, pending, pendingVersion);
    const duplicateResult = delivery.deliver(record.id, result, resultVersion);
    releaseFirst.resolve(firstDelivery === 'unavailable' ? failure : deliveredResult);
    const [posted, replied] = await Promise.all([pendingDelivery, terminalDelivery, duplicatePending, duplicateResult]);
    expect(postsWhileBlocked).toHaveLength(1);
    expect(detachedWhileBlocked).toBe(0);
    expect(posted).toEqual(firstDelivery === 'unavailable' ? failure : deliveredResult);
    expect(replied).toEqual(noticeDelivery === 'unavailable' ? noticeFailure : deliveredResult);
    const deliveries = await Promise.all(post.mock.results.map(({ value }) => value));
    const delivered = post.mock.calls.filter((_, index) => deliveries[index]?.kind === 'delivered');
    expect(delivered.every(([thread]) => thread.channelId === endpoint.channelId && thread.parentTs === endpoint.parentTs)).toBe(true);
    const approvals = delivered.flatMap(([, , blocks]) =>
      (blocks ?? []).flatMap((block) => block.type === 'actions' ? block.elements.flatMap((element) =>
        element.type === 'button' && element.action_id === SLACK_GOAL_APPROVE && element.value !== undefined
          ? [parseSlackGoalProposal(element.value)] : []) : []));
    const expected = firstDelivery === 'unavailable' ? drafts.slice(1) : drafts;
    expect(approvals).toEqual(expected.map(({ proposalId, revision: proposalRevision }) => ({
      conversationId: record.id, proposalId, revision: proposalRevision,
    })));
    expect(post.mock.calls.filter(([, text]) => text === 'Completed' || text === notice)).toEqual(firstDelivery === 'unavailable'
      ? [[endpoint, notice]] : [[endpoint, 'Completed', [{ type: 'markdown', text: 'Completed' }]]]);
    expect(post.mock.calls.at(-1)?.[1]).toBe(firstDelivery === 'unavailable' ? notice : 'Completed');
    expect(input.submit).toHaveBeenCalledOnce();
    expect(input.detach).toHaveBeenCalledExactlyOnceWith('attachment');
  } finally { await port.close(); }
});

it('passes a human /verify message from Slack to the manager conversation', async () => {
  const { port, input } = fixture();
  vi.mocked(input.open).mockResolvedValue({ attachmentId: 'attachment', read: read() });
  vi.mocked(input.submit).mockResolvedValue({ kind: 'accepted', operationId: 'verify-operation' });
  try {
    await port.receive(endpoint, '/verify');
    expect(input.submit).toHaveBeenCalledWith(expect.objectContaining({ command: { kind: 'message', text: '/verify' } }));
  } finally { await port.close(); }
});
