import { createElement } from 'react';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it, vi } from 'vitest';
import { DirectorView } from '../features/director/DirectorView.js';
import { DOWN, ManagerClientDouble } from './helpers/manager-tui-fixtures.js';
import { getLabel } from '../shared/i18n/index.js';
import { measureWidth } from '../shared/utils/grapheme.js';
import { stripAnsi } from '../shared/utils/text.js';
import { randomUUID } from 'node:crypto';
import type { SnapshotValue } from '../features/manager/conversationPort.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import type { ToolActivityEntry } from '../shared/tool-activity/types.js';

afterEach(cleanup);

const startedAt = Date.parse('2026-11-01T00:00:00Z');
const newNoticeTime = new Date(startedAt + 1000).toISOString();

function proposalClient() {
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/blog' });
  const pending = { revision: 4, managerId, repositoryDirectory: '/blog',
    summary: { objective: '記事一覧', outOfScope: ['記事編集'], acceptanceCriteria: ['公開記事を一覧できる'], constraints: [] } };
  const client = new ManagerClientDouble({ state: { conversationId: conversationId({ kind: 'daemon' }), assignment: { kind: 'daemon' },
    revision: 4, pending, approval: null, running: null, interrupted: false },
  items: [{ kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } }] });
  return { client, pending };
}

it('shows the director proposal contents and selected manager and submits one explicit approval', async () => {
  const { client, pending } = proposalClient();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => {
    const frame = app.lastFrame()!.replace(/\s+/gu, '');
    for (const text of [pending.summary.objective, ...pending.summary.outOfScope, ...pending.summary.acceptanceCriteria, pending.managerId]) {
      expect(frame).toContain(text);
    }
    expect(app.lastFrame()).toContain(getLabel('manager.summary.approve', 'en'));
    expect(app.lastFrame()).toContain(getLabel('director.dismissProposal', 'en'));
  });
  expect(client.commands()).toEqual([]);
  app.stdin.write('\x1b[A');
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{ kind: 'approve_summary', revision: 4, conversationId: client.getSnapshot().state!.conversationId }]));
});

it.each(['ja', 'en'] as const)('switches the director prompt hint between conversation, proposal controls and draft (%s)', async (lang) => {
  const { client } = proposalClient();
  const state = client.getSnapshot().state!;
  const messageHint = getLabel('director.inputHint', lang);
  const proposalHint = getLabel('director.proposalInputHint', lang);
  client.change({ state: { ...state, pending: null } });
  const app = render(createElement(DirectorView, { client, startedAt, lang, onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(messageHint));

  client.change({ state });
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(proposalHint);
    expect(app.lastFrame()).not.toContain(messageHint);
  });

  app.stdin.write('Check other work');
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain('Check other work');
    expect(app.lastFrame()).toContain(messageHint);
    expect(app.lastFrame()).not.toContain(proposalHint);
  });
  app.stdin.write('\r');
  await vi.waitFor(() => {
    expect(client.commands()).toEqual([{ kind: 'message', text: 'Check other work' }]);
    expect(app.lastFrame()).toContain(proposalHint);
  });
});

it('updates the proposal and resets the selected approval on the same director screen', async () => {
  const { client, pending } = proposalClient();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(pending.summary.objective));
  app.stdin.write('\x1b[A');
  const changed = { ...pending, revision: 5, summary: { ...pending.summary, objective: '検索付き記事一覧' } };
  client.change({ state: { ...client.getSnapshot().state!, revision: 5, pending: changed } });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(changed.summary.objective));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{ kind: 'dismiss_summary', revision: 5, conversationId: client.getSnapshot().state!.conversationId }]));
});

it.each(['disconnected', 'reading'].flatMap((status) => [true, false].map((approve) => ({ status, approve }))))(
  'does not submit a director proposal while $status (approve: $approve)', async ({ status, approve }) => {
    const { client } = proposalClient();
    client.change(status === 'disconnected' ? { connection: 'disconnected' } : { readStatus: 'reading' });
    const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel(`manager.conversation.${status}`, 'en')));
    expect(app.lastFrame()).not.toContain(getLabel('director.proposalInputHint', 'en'));
    expect(app.lastFrame()).not.toContain(getLabel('director.inputHint', 'en'));
    if (approve) app.stdin.write('\x1b[A');
    app.stdin.write('\r');
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(client.commands()).toEqual([]);
  });

it('hides the proposal controls while a director turn is running with an empty draft', async () => {
  const { client } = proposalClient();
  const state = client.getSnapshot().state!;
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  const hint = getLabel('director.proposalInputHint', 'en');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(hint));

  client.change({ state: { ...state, running: { operationId: randomUUID(), kind: 'turn' } } });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en')));
  expect(app.lastFrame()).not.toContain(hint);
  expect(app.lastFrame()).not.toContain(getLabel('director.inputHint', 'en'));
  app.stdin.write('\x1b[27u');
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(client.commands()).toEqual([]);

  client.change({ state });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(hint));
});

function humanInquiry(): Extract<SnapshotValue, { kind: 'inquiry' }> {
  return { kind: 'inquiry', inquiry: {
    target: { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/assigned' },
    objective: 'Export goal',
    question: { id: '650e8400-e29b-41d4-a716-446655440001', kind: 'question', recipient: 'human', status: 'pending',
      body: 'Which output format?', options: ['CSV', 'JSON'] },
  } };
}

it('answers a human inquiry from the initial director snapshot without sending a message to the AI', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.pendingQuestions', 'en', { count: '1' })));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
  app.stdin.write('\r');

  await vi.waitFor(() => expect(client.commands()).toEqual([{
    kind: 'answer_question', target: item.inquiry.target, questionId: item.inquiry.question.id,
    answer: { text: 'CSV' },
  }]));
});

it('closes a displayed inquiry after delegation and shows the same inquiry again when it returns to the human', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  client.change({ items: [item] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Pending questions: 1'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));

  client.change({ items: [] });
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(item.inquiry.question.body));
  app.stdin.write('\r');
  expect(client.commands()).toEqual([]);

  client.change({ items: [item] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Pending questions: 1'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{
    kind: 'answer_question', target: item.inquiry.target, questionId: item.inquiry.question.id, answer: { text: 'CSV' },
  }]));
});
it('lets the operator answer inquiries from repositories read successfully in an incomplete snapshot', async () => {
  const item = humanInquiry();
  const added: typeof item = { kind: 'inquiry', inquiry: {
    target: { goalId: randomUUID(), repositoryDirectory: '/another' },
    objective: 'Import goal',
    question: { ...item.inquiry.question, id: randomUUID(), body: 'Which import format?' },
  } };
  const client = new ManagerClientDouble({ readStatus: 'incomplete', items: [item] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.conversation.incomplete', 'en'));
    expect(app.lastFrame()).toContain(getLabel('director.pendingQuestions', 'en', { count: '1' }));
  });
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  client.change({ items: [item, added] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(added.inquiry.objective));
  app.stdin.write(DOWN);
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(added.inquiry.question.body));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{
    kind: 'answer_question', target: added.inquiry.target, questionId: added.inquiry.question.id, answer: { text: 'CSV' },
  }]));
});

it('keeps a drafted director answer while the saved inquiry snapshot is incomplete', async () => {
  const item = humanInquiry();
  delete item.inquiry.question.options;
  const draft = 'Use JSON with UTF-8';
  const client = new ManagerClientDouble({ items: [item] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  const count = getLabel('director.pendingQuestions', 'en', { count: '1' });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(count));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
  app.stdin.write(draft);
  await vi.waitFor(() => expect(app.lastFrame()).toContain(draft));
  client.change({ readStatus: 'incomplete', items: [] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.conversation.incomplete', 'en')));
  expect(app.lastFrame()).toContain(item.inquiry.question.body);
  expect(app.lastFrame()).toContain(draft);
  expect(app.lastFrame()).not.toContain(count);
  expect(client.commands()).toEqual([]);
  client.change({ readStatus: 'complete', items: [item] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(count));
  expect(app.lastFrame()).toContain(draft);
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{
    kind: 'answer_question', target: item.inquiry.target, questionId: item.inquiry.question.id, answer: { text: draft },
  }]));
});

it('keeps a CR-only bracketed paste as an unsent multi-line draft until Enter', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));

  app.stdin.write('\x1b[200~first\rsecond\x1b[201~');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('second'));
  expect(client.commands()).toEqual([]);

  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: 'first\nsecond' }]));
});

it.each(['ja', 'en'] as const)('shows queue capacity rejection in the submitting director TUI (%s)', async (lang) => {
  const client = new ManagerClientDouble();
  const message = getLabel('manager.conversation.queue_full', lang);
  client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message });
  const app = render(createElement(DirectorView, { client, startedAt, lang, onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', lang)));
  app.stdin.write('capacity request');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('capacity request'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: 'capacity request' }]));
  await vi.waitFor(() => expect(app.lastFrame()!.replace(/\s+/gu, '')).toContain(message.replace(/\s+/gu, '')));
});

it('accepts speech during a running director turn and shows its waiting count', async () => {
  const client = new ManagerClientDouble();
  client.change({ state: { ...client.getSnapshot().state!, running: { operationId: randomUUID(), kind: 'message' }, queuedMessageCount: 1 } });
  client.submit.mockResolvedValueOnce({ kind: 'accepted', operationId: randomUUID(), queuedMessageCount: 2 });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en'));
    expect(app.lastFrame()).toContain(getLabel('tui.ui.queuedCount', 'en', { count: '1' }));
  });
  app.stdin.write('new request');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('new request'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: 'new request' }]));
  await vi.waitFor(() => expect(app.lastFrame()!.replace(/\s+/gu, ' ')).toContain(getLabel('manager.conversation.queued', 'en', { count: '2' })));
  expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.busy', 'en'));
});
it('shows a remote message once and avoids repeating its own accepted message', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  const remote = { kind: 'user_message' as const, operationId: randomUUID(), message: 'Remote request' };
  client.output(remote); client.output(remote);
  await vi.waitFor(() => expect(app.lastFrame()!.split(remote.message)).toHaveLength(2));
  app.stdin.write('Local request');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Local request'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toHaveLength(1));
  const operationId = await client.operation();
  client.output({ kind: 'user_message', operationId, message: 'Local request' });
  await vi.waitFor(() => {
    expect(app.lastFrame()!.split('Local request')).toHaveLength(2);
    expect(app.lastFrame()!.split(remote.message)).toHaveLength(2);
  });
});
it.each(['ja', 'en'] as const)('shows a compact idle screen at 80 columns and detaches without cancelling in %s', async (lang) => {
  const client = new ManagerClientDouble();
  client.change({ state: { ...client.getSnapshot().state!, queuedMessageCount: 0 } });
  const exit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang, onExit: exit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', lang)));
  Object.defineProperty(app.stdout, 'columns', { configurable: true, get: () => 80 });
  app.stdout.emit('resize');
  expect(app.frames.join('\n').replace(/\s+/gu, ' ')).toContain(getLabel('director.experimentalNotice', lang));
  expect(app.frames.join('\n')).not.toMatch(/provider\s*API/iu);
  expect(app.lastFrame()).toContain(getLabel('director.inputHint', lang));
  expect(stripAnsi(app.lastFrame()!).split('\n').map((line) => line.trim())).not.toContain('director');
  expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.waiting', lang, { count: '0' }));
  expect(app.lastFrame()).not.toContain(getLabel('tui.ui.queuedCount', lang, { count: '0' }));
  expect(app.lastFrame()).not.toContain(getLabel('director.pendingQuestions', lang, { count: '0' }));
  await vi.waitFor(() => {
    for (const line of stripAnsi(app.lastFrame()!).split('\n')) expect(measureWidth(line)).toBeLessThanOrEqual(80);
  });
  app.stdin.write('status');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('status'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: 'status' }]));
  client.output({ kind: 'notice', id: 'notice', message: 'decision required' });
  client.change({ items: [{ kind: 'display_event', event: { id: 'notice', message: 'decision required' } }] });
  await vi.waitFor(() => expect(app.frames.join('\n')).toContain('decision required'));
  app.stdin.write('\x03');
  await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([{ kind: 'message', text: 'status' }]);
  app.unmount();
  expect(client.close).toHaveBeenCalled();
});

it('shows director turn status, a running tool, and completed tool details after the reply', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'ja', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'ja')));
  const operationId = randomUUID();
  const generation = 1;
  const context = { operationId, generation, callId: 'call' };
  const tool = 'mcp__takt_director__takt_tell_manager';
  const entry: ToolActivityEntry = {
    key: 'tell', toolId: 'tell', tool, input: { message: 'check queue' }, output: '', context, status: 'running', association: 'matched',
  };
  const state = { ...client.getSnapshot().state!, running: { operationId, generation, kind: 'turn' }, queuedMessageCount: 0 };
  client.output({ kind: 'running', state });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'ja')));
  client.output({ kind: 'activity', operationId, generation, activity: { kind: 'thinking' } });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.extendedThinking', 'ja')));
  client.output({ kind: 'tool_started', entry });
  client.output({ kind: 'activity', operationId, generation, activity: { kind: 'tool', tool } });
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/◆ .*takt_tell_manager.*…/u));

  const completed = { ...entry, status: 'failure' as const, result: 'request rejected\nreason one\nreason two\nvalidation detail' };
  client.output({ kind: 'tool_completed', entry: completed });
  client.output({ kind: 'activity', operationId, generation, activity: { kind: 'responding' } });
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('tui.ui.responding', 'ja'));
    expect(app.frames.join('\n')).toMatch(/◆ .*takt_tell_manager.*✗/u);
  });
  client.output({ kind: 'pending', state: { ...state, running: null } });
  client.output({ kind: 'result', operationId, result: { kind: 'reply', message: 'The handoff failed.' } });
  client.change({ items: [{ kind: 'tool_history', history: { operationId, generation, finished: true, history: { entries: [completed] } } }] });
  await vi.waitFor(() => {
    expect(app.frames.join('\n')).toContain('The handoff failed.');
    expect(app.lastFrame()).not.toContain(getLabel('tui.ui.responding', 'ja'));
    expect(app.lastFrame()).toContain('Ctrl+O');
  });
  expect(app.lastFrame()).not.toContain('validation detail');
  app.stdin.write('\x0f');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('validation detail'));
  expect(client.commands()).toEqual([]);
});

it('opens tools from multiple past turns only in the expanded history after connecting', async () => {
  const client = new ManagerClientDouble({ connection: 'disconnected', readStatus: 'incomplete' });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.conversation.disconnected', 'en')));
  const ordinaryTurn = { operationId: randomUUID(), generation: 1 };
  const noticeTurn = { operationId: randomUUID(), generation: 2 };
  const completion = { status: 'success', association: 'matched', completedAt: startedAt - 1000 } as const;
  const ordinary: ToolActivityEntry = {
    ...completion, status: 'failure', key: 'structured', tool: 'StructuredOutput', toolId: 'structured',
    context: { ...ordinaryTurn, callId: 'structured' }, input: {}, output: '', result: 'Saved structured error',
  };
  const notificationTools: ToolActivityEntry[] = [
    'mcp__takt_director__takt_notify_human',
    'takt_director_takt_list_director_history',
    'takt_get_director_history',
  ].map((tool, index) => ({
    ...completion, key: tool, tool, toolId: tool, context: { ...noticeTurn, callId: tool },
    input: { query: `Historical input ${index}` }, output: `Historical output ${index}`, result: `Historical notification ${index}`,
  }));
  client.change({ connection: 'connected', readStatus: 'complete', items: [
    { kind: 'tool_history', history: { ...ordinaryTurn, finished: true, history: { entries: [ordinary] } } },
    { kind: 'tool_history', history: { ...noticeTurn, finished: true, history: { entries: notificationTools } } },
    { kind: 'turn_result', operationId: noticeTurn.operationId, acceptedSequence: 2, result: { kind: 'reply', message: 'Previous reply' } },
  ] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Ctrl+O'));
  const transcript = app.frames.join('\n');
  expect(transcript).not.toContain('Previous reply');
  for (const entry of [ordinary, ...notificationTools]) {
    expect(transcript).not.toContain(entry.tool);
    expect(transcript).not.toContain(entry.result);
  }

  Object.defineProperty(app.stdout, 'rows', { configurable: true, value: 18 });
  app.stdout.emit('resize');
  app.stdin.write('\x0f');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(notificationTools[0]!.result));
  app.stdin.write('\x1b[6~');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(ordinary.result));
  app.stdin.write('\x0f');
  await vi.waitFor(() => {
    const frame = app.lastFrame()!;
    expect(frame).toContain(getLabel('tui.ui.toolHistoryCompact', 'en'));
    expect(frame).not.toContain(ordinary.result);
  });
});

it.each(['StructuredOutput', 'mcp__takt_director__takt_notify_human'])('shows the result of %s saved after the director screen started', async (tool) => {
  const operationId = randomUUID();
  const turn = { operationId, generation: 1 };
  const entry: ToolActivityEntry = {
    key: 'tool', tool, toolId: 'tool', context: { ...turn, callId: 'tool' },
    input: { message: 'Current tool result', summary: null }, output: '', result: 'Saved in this session', status: 'success',
    association: 'matched', completedAt: startedAt + 1000,
  };
  const client = new ManagerClientDouble({ items: [
    { kind: 'tool_history', history: { ...turn, finished: true, history: { entries: [entry] } } },
  ] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => {
    const frame = app.lastFrame()!;
    expect(frame).toContain(tool);
    expect(frame).toContain(entry.result);
  });
  client.output({ kind: 'tool_completed', entry });
  await vi.waitFor(() => expect(app.lastFrame()!.split(tool)).toHaveLength(2));
});

it('lets the operator page through tool details when a proposal fills the screen', async () => {
  const { client, pending } = proposalClient();
  const operationId = randomUUID();
  const turn = { operationId, generation: 1 };
  const resultLines = Array.from({ length: 30 }, (_, index) => `Result line ${index + 1}.`);
  const entry: ToolActivityEntry = { key: 'many', tool: 'takt_list_managers', toolId: 'many', context: { ...turn, callId: 'call' },
    input: {}, output: '', result: resultLines.join('\n'), status: 'success', association: 'matched' };
  client.change({ items: [{ kind: 'tool_history', history: { ...turn, finished: true, history: { entries: [entry] } } }] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  Object.defineProperties(app.stdout, { columns: { configurable: true, value: 80 }, rows: { configurable: true, value: 24 } });
  app.stdout.emit('resize');
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(pending.summary.objective);
    expect(app.lastFrame()).toContain(getLabel('tui.ui.toolHistoryCompact', 'en'));
  });
  app.stdin.write('\x0f');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.toolHistoryExpanded', 'en')));
  expect(app.lastFrame()).not.toContain(pending.summary.objective);
  app.stdin.write('\r');
  app.stdin.write('\x1b[6~');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(resultLines.at(-1)));
  app.stdin.write('\x1b[5~');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(resultLines.at(-1)));
  app.stdin.write('\x0f');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(pending.summary.objective));
  expect(client.commands()).toEqual([]);
});

it('suppresses saved director notifications on startup and preserves diagnostic and live notices', async () => {
  const old = { id: 'old', message: 'Previous notification' };
  const diagnostic = { id: 'diagnostic', message: 'Cannot read assigned goal' };
  const fresh = { id: 'new', message: 'New notification' };
  const missed = { id: 'missed', message: 'Notification during initial read' };
  const client = new ManagerClientDouble({ readStatus: 'incomplete', items: [
    { kind: 'display_event', directorNotificationRecordedAt: new Date(startedAt - 1000).toISOString(), event: old },
    { kind: 'display_event', event: diagnostic },
    { kind: 'display_event', directorNotificationRecordedAt: newNoticeTime, event: missed },
  ] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => {
    const frame = app.lastFrame()!;
    expect(frame).toContain(diagnostic.message);
    expect(frame).toContain(missed.message);
    expect(frame).toContain(getLabel('manager.conversation.incomplete', 'en'));
  });
  client.output({ kind: 'notice', ...fresh });
  client.change({ items: [...client.getSnapshot().items, { kind: 'display_event', directorNotificationRecordedAt: newNoticeTime, event: fresh }] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(fresh.message));
  const frame = app.lastFrame()!;
  expect(app.frames.join('\n')).not.toContain(old.message);
  expect(frame.split(fresh.message)).toHaveLength(2);
});

it('keeps the acceptance visible and appends a later manager result once in the same director screen', async () => {
  const client = new ManagerClientDouble();
  const operationId = '11111111-1111-4111-8111-111111111111';
  const accepted = `queued:${operationId}`;
  const message = `manager result ${operationId}: completed`;
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  client.output({ kind: 'result', operationId: '22222222-2222-4222-8222-222222222222', result: { kind: 'reply', message: accepted } });
  await vi.waitFor(() => expect(app.lastFrame()!.replace(/\s+/gu, ' ')).toContain(accepted));
  const notification = { kind: 'display_event' as const, directorNotificationRecordedAt: newNoticeTime, event: { id: '33333333-3333-4333-8333-333333333333', message } };
  client.refresh.mockImplementation(async () => { client.change({ items: [notification] }); });
  await vi.waitFor(() => expect(app.lastFrame()!.replace(/\s+/gu, ' ')).toContain(message), { timeout: 2000 });
  expect(app.lastFrame()!.replace(/\s+/gu, ' ')).toContain(accepted);
  await client.refresh();
  client.output({ kind: 'notice', ...notification.event });
  client.output({ kind: 'notice', id: '44444444-4444-4444-8444-444444444444', message: 'refresh complete' });
  await vi.waitFor(() => expect(app.lastFrame()).toContain('refresh complete'));
  expect(app.lastFrame()!.replace(/\s+/gu, ' ').split(message)).toHaveLength(2);
  expect(client.commands()).toEqual([]);
  app.unmount();
});

it('only shows the history tool name and status unless a manager result is inspected', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  const operationId = randomUUID();
  const generation = 1;
  const context = { operationId, generation, callId: 'result' };
  const tool = 'mcp__takt_director__takt_get_director_history';
  const body = 'Manager report available on inspection';
  const entry: ToolActivityEntry = {
    context, toolId: 'history', key: 'history', tool, status: 'running', association: 'matched',
    input: {}, output: '', transcriptSummaryOnly: true,
  };
  const state = { ...client.getSnapshot().state!, running: { operationId, generation, kind: 'turn' } };
  client.output({ kind: 'running', state });
  client.output({ kind: 'tool_started', entry });
  client.output({ kind: 'tool_output', key: entry.key, text: body, tail: '' });
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/◆ .*takt_get_director_history.*…/u));
  expect(app.frames.join('\n')).not.toContain(body);
  const completed: ToolActivityEntry = { ...entry, status: 'success', completedAt: Date.now(), result: body };
  client.output({ kind: 'tool_completed', entry: completed });
  client.output({ kind: 'pending', state: { ...state, running: null } });
  client.output({ kind: 'result', operationId, result: { kind: 'notice', message: '' } });
  client.change({ items: [{ kind: 'tool_history', history: { operationId, generation, finished: true, history: { entries: [completed] } } }] });
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/◆ .*takt_get_director_history.*✓/u));
  expect(app.frames.join('\n')).not.toContain(body);
  app.stdin.write('\x0f');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(body));
  app.unmount();
});

it.each([false, true])('closes an externally removed Director question and retains its discussion draft (proposal=%s)', async (hasProposal) => {
  const target = { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/project' };
  const question = createInquiry({ body: 'Which branch?', options: ['A', 'B'] });
  const proposal = hasProposal ? proposalClient() : undefined;
  const client = proposal?.client ?? new ManagerClientDouble({ items: [] });
  const { state, items } = client.getSnapshot();
  client.change({ items: [...items, { kind: 'inquiry', inquiry: { target, question, objective: 'Choose a branch' } }] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  try {
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Pending questions: 1'));
    if (!hasProposal) app.stdin.write('Original draft');
    app.stdin.write('\x12');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
    app.stdin.write('\r');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Discuss this question'));
    app.stdin.write('\t');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('› Discuss this question'));
    app.stdin.write('\r');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussing question'));
    app.stdin.write('Discussion draft');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussion draft'));
    client.change({ items });
    const savedNotice = getLabel('manager.discussionDraftSaved', 'en');
    await vi.waitFor(() => {
      expect(app.lastFrame()).toContain(savedNotice);
      expect(app.lastFrame()).not.toContain('Discussing question');
    });
    expect(savedNotice).not.toMatch(/[↑↓]/u);
    expect(client.commands()).toEqual([]);

    const expectedCommands = proposal === undefined ? [] : [
      { kind: 'approve_summary', revision: proposal.pending.revision, conversationId: state!.conversationId },
    ];
    if (proposal !== undefined) {
      expect(app.lastFrame()).toContain(getLabel('director.proposalInputHint', 'en'));
      app.stdin.write('\x1b[A');
      app.stdin.write('\r');
      await vi.waitFor(() => expect(client.commands()).toEqual(expectedCommands));
      client.change({ state: { ...state!, pending: null } });
      await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.inputHint', 'en')));
    } else {
      expect(app.lastFrame()).toContain('Original draft');
      app.stdin.write('\x1b[27u');
    }
    app.stdin.write('\x1b[A');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussion draft'));
    expect(client.commands()).toEqual(expectedCommands);
  } finally { app.unmount(); }
});

it('finds a PR prepared before the Director TUI opened without replaying its notice', async () => {
  const manager = { kind: 'repository' as const, repositoryDirectory: '/project', repositoryDirectories: ['/project'] };
  const preparedPr = { number: 313, url: 'https://github.com/team/project/pull/313', head: 'a'.repeat(40) };
  const client = new ManagerClientDouble({ items: [
    { kind: 'director_manager', manager },
    { kind: 'director_goal', managerId: conversationId(manager), preparedPr, goal: {
      id: '550e8400-e29b-41d4-a716-446655440010', repositoryDirectory: '/project', objective: 'Roll out the new timeout',
      status: 'awaiting_merge', executionStatus: 'active', awaitingHumanMerge: true,
    } },
    { kind: 'display_event', event: { id: 'prepared-pr-313', message: 'History before the TUI opened' },
      directorNotificationRecordedAt: new Date(startedAt - 1000).toISOString() },
  ] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  try {
    await vi.waitFor(() => expect(app.lastFrame()).toContain('PRs with saved preparation: 1'));
    expect(app.lastFrame()).not.toContain('History before the TUI opened');
    app.stdin.write('\x07');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('PR #313 · preparation saved'));
    app.stdin.write('\r');
    await vi.waitFor(() => {
      expect(app.lastFrame()).toContain(preparedPr.url);
      expect(app.lastFrame()).toContain(preparedPr.head);
    });
  } finally { app.unmount(); }
});

it('opens read-only goal and manager lists, retains the draft, and follows snapshot updates', async () => {
  const workspaceId = '650e8400-e29b-41d4-a716-446655440023';
  const manager = { kind: 'workspace' as const, workspaceId, name: 'Delivery workspace', repositoryDirectories: ['/org/export', '/org/import'] };
  const goal: SnapshotValue = { kind: 'director_goal', managerId: conversationId(manager), goal: {
    id: '550e8400-e29b-41d4-a716-446655440010', repositoryDirectory: '/org/export', objective: 'Export monthly data',
    status: 'created', executionStatus: 'paused', awaitingHumanMerge: false,
  } };
  const directorManager: SnapshotValue = { kind: 'director_manager', manager };
  const client = new ManagerClientDouble({ items: [directorManager, goal] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Ctrl+G Goals / Ctrl+L Managers'));
  app.stdin.write('Prior conversation draft');
  app.stdin.write('\x07');
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain('Export monthly data');
    expect(app.lastFrame()).toContain(getLabel('manager.goalStates.paused', 'en'));
    expect(app.lastFrame()).toContain(manager.name);
  });
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(goal.goal.id));
  app.stdin.write('\x1b[27u');
  app.stdin.write('\x1b[27u');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Prior conversation draft'));
  app.stdin.write('\x0c');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(manager.name));
  app.stdin.write('\r');
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain('/org/export');
    expect(app.lastFrame()).toContain('/org/import');
  });
  app.stdin.write('\x1b[27u');
  client.change({ items: [], readStatus: 'incomplete' });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.inventory.incomplete', 'en')));
  client.change({ readStatus: 'complete' });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.inventory.noManagers', 'en')));
  expect(client.commands()).toEqual([]);
});

it('discusses the precise director question through the conversation composer only on send', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Pending questions: 1'));
  app.stdin.write('Prior draft');
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Discuss this question'));
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('› Discuss this question'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussing question'));
  expect(client.commands()).toEqual([]);
  app.stdin.write('What is the tradeoff between the options?');
  app.stdin.write('\r');
  await vi.waitFor(() => {
    expect(client.commands()).toEqual([{ kind: 'message', text: expect.stringContaining(item.inquiry.question.id) }]);
    const command = client.commands()[0];
    expect(command).toMatchObject({ text: expect.stringContaining('"/assigned"') });
    expect(command).toMatchObject({ text: expect.stringContaining('What is the tradeoff between the options?') });
    expect(app.lastFrame()).toContain('Prior draft');
  });
});
