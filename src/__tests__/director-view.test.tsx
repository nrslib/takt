import { createElement } from 'react';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it, vi } from 'vitest';
import { DirectorView } from '../features/director/DirectorView.js';
import { DOWN, ESC, ManagerClientDouble } from './helpers/manager-tui-fixtures.js';
import { deferred } from './helpers/daemon-turn.js';
import { getLabel } from '../shared/i18n/index.js';
import { measureWidth } from '../shared/utils/grapheme.js';
import { stripAnsi } from '../shared/utils/text.js';
import { randomUUID } from 'node:crypto';
import type { SnapshotValue } from '../features/manager/conversationPort.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import type { ToolActivityEntry } from '../shared/tool-activity/types.js';
import { directorNoticeAttribution } from '../features/director/notificationDisplay.js';

afterEach(cleanup);

const startedAt = Date.parse('2026-11-01T00:00:00Z');
const newNoticeTime = new Date(startedAt + 1000).toISOString();
const CTRL_C = '\x03';
const CTRL_D = '\x04';
const TAB = '\t';
const GOAL_MENU = '\x07';

function proposalClient() {
  const managerId = conversationId({ kind: 'repository', repositoryDirectory: '/blog' });
  const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, managerId, repositoryDirectory: '/blog',
    summary: { objective: '記事一覧', outOfScope: ['記事編集'], acceptanceCriteria: ['公開記事を一覧できる'], constraints: [] } };
  const client = new ManagerClientDouble({ state: { conversationId: conversationId({ kind: 'daemon' }), assignment: { kind: 'daemon' },
    revision: 4, proposals: [pending], approvals: [], running: null, interrupted: false },
  items: [{ kind: 'assignment', assignment: { kind: 'daemon', repositoryDirectories: [] } }] });
  return { client, pending };
}

it('keeps masking user messages, replies, notices and progress outside turn_text', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  const operationId = randomUUID();
  client.output({ kind: 'user_message', operationId, message: 'user sk-abcdefghijk' });
  client.output({ kind: 'reply', operationId, message: 'reply sk-abcdefghijk' });
  client.output({ kind: 'progress', operationId, message: 'progress sk-abcdefghijk' });
  client.output({ kind: 'notice', id: randomUUID(), message: 'notice sk-abcdefghijk' });
  client.output({ kind: 'result', operationId, result: { kind: 'reply', message: 'result sk-abcdefghijk' } });
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    for (const label of ['user', 'reply', 'progress', 'notice', 'result']) expect(frame).toContain(`${label} [REDACTED]`);
    expect(frame.replace(/[│\s]/gu, '')).not.toContain('abcdefghijk');
  });
});

it.each(['ja', 'en'] as const)('distinguishes complete director progress from the single final reply (%s)', async (lang) => {
  const client = new ManagerClientDouble();
  const operationId = randomUUID();
  client.change({ state: { ...client.getSnapshot().state!, running: { operationId, generation: 1, kind: 'turn' } } });
  const app = render(createElement(DirectorView, { client, startedAt, lang, onExit: vi.fn() }));
  const lines = ['調査開始', '本文'.repeat(180), '調査終了'];
  const author = getLabel('director.author', lang);
  client.output({ kind: 'turn_text', operationId, generation: 1, message: lines.join('\n') });
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!).replace(/\s/gu, '');
    expect(frame).toContain(`◇${author}｜${lines[0]}`);
    for (const line of lines) expect(frame).toContain(line);
  });
  client.output({ kind: 'result', operationId, result: { kind: 'reply', message: '確定した返答' } });
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!).replace(/\s/gu, '');
    expect(frame).toContain(`●${author}｜確定した返答`);
    expect(frame.match(/確定した返答/gu)).toHaveLength(1);
    expect(frame).toContain(`◇${author}｜${lines[0]}`);
    for (const line of lines) expect(frame).toContain(line);
  });
});

it('shows one director result when no progress was delivered', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  client.output({ kind: 'result', operationId: randomUUID(), result: { kind: 'reply', message: 'Final reply only' } });
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    expect(frame).toContain('● Director｜Final reply only');
    expect(frame.match(/Final reply only/gu)).toHaveLength(1);
  });
});

it.each([
  { style: 'plain', value: 'sk-directorproposalfixture' },
  { style: 'with terminal styling', value: 's\x1b[31mk-directorproposalfixture\x1b[0m' },
])('masks $style sensitive details in the Director proposal', async ({ value }) => {
  const { client, pending } = proposalClient();
  const state = client.getSnapshot().state!;
  client.change({ state: { ...state, proposals: [{
    ...pending, summary: { ...pending.summary, objective: `Export ${value}` },
  }] } });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  app.stdin.write('\x10');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('blog · Export [REDACTED]'));
  app.stdin.write('\r');
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    expect(frame).toContain('Export [REDACTED]');
    expect(frame.replace(/[│\s]/gu, '')).not.toContain('directorproposalfixture');
  });
});

it.each([
  { newline: 'LF', separator: '\n' },
  { newline: 'CRLF', separator: '\r\n' },
  { newline: 'CR', separator: '\r' },
])('keeps $newline proposal line breaks when opening the detail from a compact list', async ({ separator }) => {
  const { client, pending } = proposalClient();
  const objectiveLines = ['CSVを出力する', '保存形式を保つ', '既存の列を残す'];
  const objective = objectiveLines.join(separator);
  const state = client.getSnapshot().state!;
  client.change({ state: { ...state, proposals: [{ ...pending, summary: { ...pending.summary, objective } }] } });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'ja', onExit: vi.fn() }));
  Object.defineProperty(app.stdout, 'columns', { configurable: true, value: 44 });
  Object.defineProperty(app.stdout, 'rows', { configurable: true, value: 24 });
  app.stdout.emit('resize');
  app.stdin.write('\x10');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(`blog · ${objectiveLines[0]}`));
  expect(app.lastFrame()).not.toContain(objectiveLines[1]);
  app.stdin.write('\r');
  await vi.waitFor(() => {
    const rows = stripAnsi(app.lastFrame()!).split('\n').map((row) => row.replace(/^│|│$/gu, '').trim());
    const objectiveRow = `${getLabel('manager.summary.objective', 'ja')}: ${objectiveLines[0]}`;
    const firstLine = rows.indexOf(objectiveRow);
    expect(firstLine).toBeGreaterThanOrEqual(0);
    expect(rows.slice(firstLine + 1, firstLine + objectiveLines.length)).toEqual(objectiveLines.slice(1));
  });
  expect(client.commands()).toEqual([]);
});

function humanInquiry(): Extract<SnapshotValue, { kind: 'inquiry' }> {
  return { kind: 'inquiry', inquiry: {
    target: { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/assigned' },
    objective: 'Export goal',
    question: { id: '650e8400-e29b-41d4-a716-446655440001', kind: 'question', recipient: 'human', status: 'pending',
      body: 'Which output format?', options: ['CSV', 'JSON'] },
  } };
}

it('puts the inquiry badge on the Director shortcut in both layouts', async () => {
  const first = humanInquiry();
  const second = humanInquiry();
  second.inquiry.question.id = randomUUID();
  const client = new ManagerClientDouble({ items: [first, second] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'ja', onExit: vi.fn() }));
  const fullHint = getLabel('director.inputHint', 'ja', { count: '(2)' });
  const compactHint = getLabel('director.compactInputHint', 'ja', { count: '(2)' });
  const fullColumns = measureWidth(fullHint) + 2;
  const compactColumns = measureWidth(compactHint) + 2;
  expect(compactColumns).toBeLessThan(measureWidth(fullHint));
  Object.defineProperty(app.stdout, 'columns', { configurable: true, value: fullColumns });
  app.stdout.emit('resize');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Ctrl+R 問合せ(2)'));

  Object.defineProperty(app.stdout, 'columns', { configurable: true, value: compactColumns });
  app.stdout.emit('resize');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('^R 問合せ(2)'));

  client.change({ items: [] });
  await vi.waitFor(() => {
    expect(app.lastFrame()).toMatch(/\^R 問合せ(?:\s|$)/u);
    expect(app.lastFrame()).not.toContain('問合せ(0)');
    expect(app.lastFrame()).not.toContain('問合せ(2)');
  });
});

it('answers a human inquiry from the initial director snapshot without sending a message to the AI', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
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
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));

  client.change({ items: [] });
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(item.inquiry.question.body));
  app.stdin.write('\r');
  expect(client.commands()).toEqual([]);

  client.change({ items: [item] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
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
    expect(app.lastFrame()).toContain('Q&A(1)');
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
  const count = 'Q&A(1)';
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
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.incomplete', 'en')));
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

it.each(['ja', 'en'] as const)('requests single or batch Director goal proposals based on /make-goal input (%s)', async (lang) => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang, onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', lang)));

  for (const text of ['`/make-goal`', '/make-goal please', '/make', '  /make-goal  ']) {
    app.stdin.write(`\x1b[200~${text}\x1b[201~`);
    await vi.waitFor(() => expect(app.lastFrame()).toContain(text.trim()));
    app.stdin.write('\r');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', lang)));
  }

  await vi.waitFor(() => expect(client.commands()).toEqual([
    { kind: 'message', text: '`/make-goal`' },
    { kind: 'message', text: '/make-goal please', requestProposal: true, requestProposalBatch: true },
    { kind: 'message', text: '/make' },
    { kind: 'message', text: getLabel('director.goalProposalRequest', lang), display: false, requestProposal: true },
  ]));
});

it('completes /make-goal with Tab and waits for Enter to request a Director proposal', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));

  app.stdin.write('/make');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.makeGoalDescription', 'en')));
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('❯ /make-goal'));
  expect(client.commands()).toEqual([]);
  app.stdin.write('\r');

  await vi.waitFor(() => expect(client.commands()).toEqual([
    { kind: 'message', text: getLabel('director.goalProposalRequest', 'en'), display: false, requestProposal: true },
  ]));
});

it('keeps /make-goal as discussion text while discussing a Director question', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Discuss this question'));
  app.stdin.write('\t');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('› Discuss this question'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussing question'));

  app.stdin.write('/make-goal');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('/make-goal'));
  app.stdin.write('\r');

  await vi.waitFor(() => expect(client.commands()).toEqual([{
    kind: 'message', text: expect.stringMatching(new RegExp(`${item.inquiry.question.id}[\\s\\S]*/make-goal$`, 'u')),
  }]));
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
  const receipt = getLabel('manager.conversation.queued', 'en', { count: '2' });
  await vi.waitFor(() => expect(stripAnsi(app.lastFrame()!).replace(/\s+/gu, ' ')).toContain(`· ${receipt}`));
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
it.each(['ja', 'en'] as const)('keeps labels in narrow shortcuts and detaches without cancelling in %s', async (lang) => {
  const client = new ManagerClientDouble();
  client.change({ state: { ...client.getSnapshot().state!, queuedMessageCount: 0 } });
  const exit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang, onExit: exit }));
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    expect(frame).toContain(getLabel('director.placeholder', lang));
    expect(frame.trimStart()).toMatch(/^╭/u);
  });
  const fullHint = getLabel('director.inputHint', lang, { count: '' });
  const compactHint = getLabel('director.compactInputHint', lang, { count: '' });
  const compactColumns = measureWidth(compactHint) + 2;
  const fullColumns = measureWidth(fullHint) + 2;
  const wrapColumns = 42;
  expect(compactColumns).toBeLessThan(measureWidth(fullHint));
  Object.defineProperty(app.stdout, 'columns', { configurable: true, get: () => compactColumns });
  app.stdout.emit('resize');
  expect(app.frames.join('\n')).not.toMatch(/provider\s*API/iu);
  await vi.waitFor(() => expect(app.lastFrame()!.split('\n').at(-1)).toBe(compactHint));
  Object.defineProperty(app.stdout, 'columns', { configurable: true, value: fullColumns });
  app.stdout.emit('resize');
  await vi.waitFor(() => expect(app.lastFrame()!.split('\n').at(-1)).toBe(fullHint));
  Object.defineProperty(app.stdout, 'columns', { configurable: true, value: wrapColumns });
  app.stdout.emit('resize');
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    const footer = frame.slice(frame.lastIndexOf('╰')).split('\n').slice(1);
    expect(footer.length).toBeGreaterThan(1);
    expect(footer.map((line) => line.trimEnd()).join('  ')).toBe(compactHint);
  });
  expect(stripAnsi(app.lastFrame()!).split('\n').map((line) => line.trim())).not.toContain('director');
  expect(app.lastFrame()).not.toContain(getLabel('manager.conversation.waiting', lang, { count: '0' }));
  expect(app.lastFrame()).not.toContain(getLabel('tui.ui.queuedCount', lang, { count: '0' }));
  expect(app.lastFrame()).not.toContain(lang === 'ja' ? '問合せ(0)' : 'Q&A(0)');
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    for (const line of frame.slice(frame.lastIndexOf('╭')).split('\n')) expect(measureWidth(line)).toBeLessThanOrEqual(wrapColumns);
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

it('shows one status line above a blank row while keeping tool details in expanded history', async () => {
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
  await vi.waitFor(() => {
    const lines = stripAnsi(app.lastFrame()!).split('\n');
    const prompt = lines.findIndex((line) => line.startsWith('╭'));
    expect(lines.slice(prompt - 2, prompt + 1)).toEqual([expect.stringMatching(/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] .*takt_tell_manager/u), '', expect.stringMatching(/^╭/u)]);
    expect(lines.filter((line) => line.includes('takt_tell_manager'))).toHaveLength(1);
  });

  const completed = { ...entry, status: 'failure' as const, result: 'request rejected\nreason one\nreason two\nvalidation detail' };
  client.output({ kind: 'tool_completed', entry: completed });
  client.output({ kind: 'activity', operationId, generation, activity: { kind: 'responding' } });
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('tui.ui.responding', 'ja'));
    expect(app.frames.join('\n')).not.toMatch(/◆|validation detail/u);
  });
  client.output({ kind: 'pending', state: { ...state, running: null } });
  client.output({ kind: 'result', operationId, result: { kind: 'reply', message: 'The handoff failed.' } });
  client.change({ items: [{ kind: 'tool_history', history: { operationId, generation, finished: true, history: { entries: [completed] } } }] });
  await vi.waitFor(() => {
    expect(app.frames.join('\n')).toContain('Director｜The handoff failed.');
    expect(app.lastFrame()).not.toContain(getLabel('tui.ui.responding', 'ja'));
    expect(app.lastFrame()).toMatch(/Ctrl\+O|\^O/u);
  });
  expect(app.lastFrame()).not.toMatch(/◆|validation detail|\[末尾\]|PageUp/u);
  app.stdin.write('\x0f');
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain('validation detail');
    expect(app.lastFrame()).toMatch(/◆ ✗ .*takt_tell_manager/u);
    expect(app.lastFrame()).toContain('[末尾]');
    expect(app.lastFrame()).toContain('PageUp/PageDown');
  });
  app.stdin.write('\x0f');
  await vi.waitFor(() => expect(app.lastFrame()).not.toMatch(/◆|validation detail|\[末尾\]|PageUp/u));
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
  await vi.waitFor(() => {
    expect(app.lastFrame()).toMatch(/Ctrl\+O|\^O/u);
    expect(app.lastFrame()).toContain('Director｜Previous reply');
  });
  const transcript = app.frames.join('\n');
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
    expect(frame).not.toMatch(/◆|PageUp|\[end\]/u);
    expect(frame).not.toContain(ordinary.result);
  });
});

it.each(['StructuredOutput', 'mcp__takt_director__takt_notify_human'])('shows the result of %s saved after startup only in expanded history', async (tool) => {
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
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/Ctrl\+O|\^O/u));
  expect(app.lastFrame()).not.toContain(tool);
  expect(app.lastFrame()).not.toContain(entry.result);
  client.output({ kind: 'tool_completed', entry });
  app.stdin.write('\x0f');
  await vi.waitFor(() => {
    const frame = app.lastFrame()!;
    expect(frame.split(tool)).toHaveLength(2);
    expect(frame).toContain(entry.result);
  });
});

it('lets the operator page through tool details while proposals are pending', async () => {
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
    expect(app.lastFrame()).toMatch(/Ctrl\+O|\^O/u);
    expect(app.lastFrame()).not.toContain('PageUp/PageDown');
  });
  app.stdin.write('\x0f');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.toolHistoryExpanded', 'en')));
  app.stdin.write('\r');
  app.stdin.write('\x1b[6~');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(resultLines.at(-1)));
  app.stdin.write('\x1b[5;5~');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(resultLines.at(-1)));
  expect(app.lastFrame()).toContain(getLabel('tui.ui.toolHistoryExpanded', 'en'));
  app.stdin.write('\x0f');
  app.stdin.write('\x10');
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

it.each(['ja', 'en'] as const)('formats Director and Manager notices with compact source attribution (%s)', async (lang) => {
  const target = { cwd: '/path/to/repository', goalId: randomUUID(), managerId: conversationId({ kind: 'repository', repositoryDirectory: '/path/to/repository' }) };
  const notice = { id: 'director-target-notice', turnOperationId: randomUUID(), subject: { key: 'goal', state: 'done', target },
    message: `${target.cwd} (${target.goalId}): PR #13 merged` };
  const operationId = randomUUID();
  const manager = { id: `result-${operationId}`, message: `${target.managerId} (${operationId}): Verification finished` };
  const client = new ManagerClientDouble({ items: [{ kind: 'display_event', event: notice,
    directorNotificationRecordedAt: newNoticeTime, directorNotice: directorNoticeAttribution(notice) }] });
  const app = render(createElement(DirectorView, { client, startedAt, lang, onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Director｜repository · PR #13 merged'));
  client.output({ kind: 'notice', ...manager, directorNotice: directorNoticeAttribution(manager) });
  client.output({ kind: 'notice', id: 'older-notice', message: 'Saved message without source metadata' });
  await vi.waitFor(() => {
    const transcript = app.lastFrame()!;
    expect(transcript).toContain(`Manager｜${target.managerId.slice(8, 16)} · Verification finished`);
    expect(transcript).toContain('Director｜Saved message without source metadata');
    for (const fullId of [target.cwd, target.goalId, target.managerId, operationId]) expect(transcript).not.toContain(fullId);
  });
});

it('attributes model replies without labeling framework notices as Director speech', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  const dismissal = getLabel('manager.conversation.dismissed', 'en');
  const clear = getLabel('manager.conversation.cleared', 'en');
  for (const message of [dismissal, clear]) client.output({ kind: 'result', operationId: randomUUID(), result: { kind: 'notice', message } });
  client.output({ kind: 'result', operationId: randomUUID(), result: { kind: 'reply', message: 'I checked the pending work.' } });
  await vi.waitFor(() => {
    const lines = stripAnsi(app.lastFrame()!).split('\n');
    for (const message of [dismissal, clear]) expect(lines.filter((line) => line.includes(message))).toEqual([`● ${message}`]);
    expect(lines).toContain('● Director｜I checked the pending work.');
  });
});

it('adds a separator only at the boundary between consecutive Director and Manager messages', async () => {
  const client = new ManagerClientDouble();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  const operationId = randomUUID();
  const generation = 1;
  const state = { ...client.getSnapshot().state!, running: { kind: 'turn' as const, operationId, generation } };
  client.output({ kind: 'running', state });
  client.output({ kind: 'turn_text', operationId, generation, message: 'I will check.\n\nThis is the same message.' });
  client.output({ kind: 'pending', state: { ...state, running: null } });
  client.output({ kind: 'result', operationId, result: { kind: 'reply', message: 'The check is complete.' } });
  const notice = { id: 'manager-result', message: 'The report is ready.' };
  const directorNotice = { author: 'manager' as const };
  client.output({ kind: 'notice', ...notice, directorNotice });
  client.change({ connection: 'disconnected', readStatus: 'incomplete' });
  const missedNotice = { id: 'missed-notice', message: 'The summary is ready too.' };
  client.change({ connection: 'connected', readStatus: 'complete', items: [
    { kind: 'display_event', event: notice, directorNotice, directorNotificationRecordedAt: newNoticeTime },
    { kind: 'display_event', event: missedNotice, directorNotice, directorNotificationRecordedAt: newNoticeTime },
  ] });
  await vi.waitFor(() => expect(app.lastFrame()).toContain(missedNotice.message));
  client.output({ kind: 'user_message', operationId: randomUUID(), message: 'Show the report.' });
  client.output({ kind: 'result', operationId: randomUUID(), result: { kind: 'reply', message: 'Here it is.' } });
  client.output({ kind: 'progress', operationId: randomUUID(), message: 'Framework progress' });
  client.output({ kind: 'result', operationId: randomUUID(), result: { kind: 'reply', message: 'The report is open.' } });

  await vi.waitFor(() => {
    const lines = stripAnsi(app.lastFrame()!).split('\n');
    const end = lines.findIndex((line) => line.includes('The report is open.'));
    expect(end).toBeGreaterThan(0);
    expect(lines.slice(0, end + 1).map((line) => line.trim()).filter(Boolean)).toEqual([
      '◇ Director｜I will check.',
      'This is the same message.',
      '● Director｜The check is complete.',
      expect.stringMatching(/^─+$/u),
      '● Manager｜The report is ready.',
      expect.stringMatching(/^─+$/u),
      '● Manager｜The summary is ready too.',
      '❯ Show the report.',
      '● Director｜Here it is.',
      '● Framework progress',
      '● Director｜The report is open.',
    ]);
  });
});

it.each([false, true])('reports one slow snapshot failure and resumes polling (connection error: %s)', async (connectionError) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const client = new ManagerClientDouble();
  const request = deferred<void>();
  const failure = new Error('Snapshot poll failed');
  const started = deferred<void>();
  client.refresh.mockImplementation(() => { started.resolve(); return request.promise; });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  try {
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
    await vi.advanceTimersByTimeAsync(2_000);
    await started.promise;
    if (connectionError) client.change({ connection: 'disconnected', readStatus: 'incomplete', error: failure.message });
    request.reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(app.lastFrame()).toContain(failure.message));
    const lines = stripAnsi(app.lastFrame()!).split('\n');
    expect(lines.filter((line) => line.includes(failure.message))).toHaveLength(1);
    expect(client.refresh).toHaveBeenCalledOnce();

    if (connectionError) client.change({ connection: 'connected', readStatus: 'complete', error: null });
    client.refresh.mockClear().mockResolvedValue();
    await vi.advanceTimersByTimeAsync(500);
    expect(client.refresh).toHaveBeenCalledOnce();
    app.unmount();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(client.refresh).toHaveBeenCalledOnce();
  } finally {
    app.unmount();
    vi.useRealTimers();
  }
});

it.each([false, true])('shares a failed snapshot between the poll and an accepted inquiry answer (connection error: %s)', async (connectionError) => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const request = deferred<void>();
  const failure = new Error('Snapshot after answer failed');
  client.refresh.mockImplementation(() => request.promise);
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  try {
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
    app.stdin.write('\x12');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.objective));
    app.stdin.write('\r');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
    await vi.advanceTimersByTimeAsync(500);
    expect(client.refresh).toHaveBeenCalledOnce();

    app.stdin.write('\r');
    await vi.waitFor(() => {
      expect(client.commands()).toEqual([{
        kind: 'answer_question', target: item.inquiry.target, questionId: item.inquiry.question.id, answer: { text: 'CSV' },
      }]);
      expect(app.lastFrame()).not.toContain(item.inquiry.question.body);
    });
    if (connectionError) client.change({ connection: 'disconnected', readStatus: 'incomplete', error: failure.message });
    request.reject(failure);
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(app.lastFrame()).toContain(failure.message));
    const lines = stripAnsi(app.lastFrame()!).split('\n');
    expect(lines.filter((line) => line.includes(failure.message))).toHaveLength(1);
    expect(client.refresh).toHaveBeenCalledOnce();
  } finally {
    app.unmount();
    vi.useRealTimers();
  }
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
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en')));
  expect(app.lastFrame()).not.toMatch(/◆|PageUp/u);
  expect(app.frames.join('\n')).not.toContain(body);
  const completed: ToolActivityEntry = { ...entry, status: 'success', completedAt: Date.now(), result: body };
  client.output({ kind: 'tool_completed', entry: completed });
  client.output({ kind: 'pending', state: { ...state, running: null } });
  client.output({ kind: 'result', operationId, result: { kind: 'notice', message: '' } });
  client.change({ items: [{ kind: 'tool_history', history: { operationId, generation, finished: true, history: { entries: [completed] } } }] });
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('tui.ui.thinking', 'en')));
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
  const { items } = client.getSnapshot();
  client.change({ items: [...items, { kind: 'inquiry', inquiry: { target, question, objective: 'Choose a branch' } }] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  try {
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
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

    if (!hasProposal) expect(app.lastFrame()).toContain('Original draft');
    app.stdin.write('\x1b[27u');
    app.stdin.write('\x1b[A');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussion draft'));
    expect(client.commands()).toEqual([]);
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
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
    expect(app.lastFrame()).not.toMatch(/PR.*prepar/iu);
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
    id: '550e8400-e29b-41d4-a716-446655440010', repositoryDirectory: '/org/export',
    objective: 'Export monthly data s\x1b[31mk-inventoryfixture\x1b[0m\rKeep the previous data',
    status: 'created', executionStatus: 'paused', awaitingHumanMerge: false,
  } };
  const directorManager: SnapshotValue = { kind: 'director_manager', manager };
  const client = new ManagerClientDouble({ items: [directorManager, goal] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/(?:Ctrl\+G|\^G).*(?:Ctrl\+L|\^L)/u));
  app.stdin.write('Prior conversation draft');
  app.stdin.write('\x07');
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    expect(frame).toMatch(/│\s*Export monthly data \[REDACTED\]\s*│/u);
    expect(frame.replace(/[│\s]/gu, '')).not.toContain('inventoryfixture');
    expect(frame).toContain(getLabel('manager.goalStates.paused', 'en'));
    expect(frame).toContain(manager.name);
  });
  app.stdin.write('\r');
  await vi.waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    expect(frame).toContain(goal.goal.id);
    const lines = frame.split('\n').map((line) => line.replace(/^│\s*|\s*│$/gu, ''));
    const firstLine = lines.indexOf('Export monthly data [REDACTED]');
    expect(firstLine).toBeGreaterThanOrEqual(0);
    expect(lines[firstLine + 1]).toBe('Keep the previous data');
    expect(frame.replace(/[│\s]/gu, '')).not.toContain('inventoryfixture');
  });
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
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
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

it('clears the Director conversation draft on Ctrl+C without closing or sending, then submits the next message', async () => {
  const client = new ManagerClientDouble();
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));

  app.stdin.write('half-written');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('half-written'));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en'));
    expect(app.lastFrame()).not.toContain('half-written');
  });
  expect(onExit).not.toHaveBeenCalled();
  expect(client.commands()).toEqual([]);

  app.stdin.write('next message');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('next message'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: 'next message' }]));
});

it.each([
  ['spaces only', '   '],
  ['multiline', 'first line\nsecond line'],
  ['image placeholder', '[Image #1]'],
])('clears %s as a Director draft on Ctrl+C without exiting', async (_name, draft) => {
  const client = new ManagerClientDouble();
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));

  app.stdin.write('\x1b[200~' + draft + '\x1b[201~');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('director.placeholder', 'en')));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  expect(onExit).not.toHaveBeenCalled();
  expect(client.commands()).toEqual([]);
});

it('leaves the Director screen on the second Ctrl+C after clearing the draft', async () => {
  const client = new ManagerClientDouble();
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));

  app.stdin.write('cleared draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('cleared draft'));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  expect(onExit).not.toHaveBeenCalled();

  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([]);
});

it('leaves the Director screen on Ctrl+C with an empty draft and on Ctrl+D with a draft', async () => {
  const firstClient = new ManagerClientDouble();
  const firstExit = vi.fn();
  const first = render(createElement(DirectorView, { client: firstClient, startedAt, lang: 'en', onExit: firstExit }));
  await vi.waitFor(() => expect(first.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  first.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(firstExit).toHaveBeenCalledOnce());
  first.unmount();

  const secondClient = new ManagerClientDouble();
  const secondExit = vi.fn();
  const second = render(createElement(DirectorView, { client: secondClient, startedAt, lang: 'en', onExit: secondExit }));
  await vi.waitFor(() => expect(second.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  second.stdin.write('draft kept for Ctrl+D');
  await vi.waitFor(() => expect(second.lastFrame()).toContain('draft kept for Ctrl+D'));
  second.stdin.write(CTRL_D);
  await vi.waitFor(() => expect(secondExit).toHaveBeenCalledOnce());
  expect(secondClient.commands()).toEqual([]);
});

it('clears a Director draft during a running turn without aborting it or closing the screen', async () => {
  const client = new ManagerClientDouble();
  const operationId = randomUUID();
  client.change({ state: { ...client.getSnapshot().state!, running: { operationId, generation: 1, kind: 'turn' } } });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en')));

  app.stdin.write('draft during turn');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft during turn'));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en'));
    expect(app.lastFrame()).not.toContain('draft during turn');
    expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en'));
  });
  expect(client.commands()).toEqual([]);
  expect(onExit).not.toHaveBeenCalled();
});

it('closes the Director screen on Ctrl+C with an empty draft during a running turn without aborting it', async () => {
  const client = new ManagerClientDouble();
  const operationId = randomUUID();
  client.change({ state: { ...client.getSnapshot().state!, running: { operationId, generation: 1, kind: 'turn' } } });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('tui.ui.thinking', 'en')));

  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([]);
});

it('clears a Director answer draft on Ctrl+C and keeps the answer field open', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
  app.stdin.write('draft answer');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft answer'));

  app.stdin.write(CTRL_C);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.answerPrompt', 'en'));
    expect(app.lastFrame()).not.toContain('draft answer');
  });
  expect(onExit).not.toHaveBeenCalled();
  expect(client.commands()).toEqual([]);

  app.stdin.write('next answer');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('next answer'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{
    kind: 'answer_question', target: item.inquiry.target, questionId: item.inquiry.question.id, answer: { text: 'next answer' },
  }]));
});

it('closes the Director screen on Ctrl+C when the answer or consultation draft is empty', async () => {
  for (const discussion of [false, true]) {
    const item = humanInquiry();
    const client = new ManagerClientDouble({ items: [item] });
    const onExit = vi.fn();
    const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
    app.stdin.write('\x12');
    await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
    app.stdin.write('\r');
    await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
    if (discussion) {
      app.stdin.write(TAB);
      await vi.waitFor(() => expect(app.lastFrame()).toContain('› Discuss this question'));
      app.stdin.write('\r');
      await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussing question'));
    }
    app.stdin.write(CTRL_C);
    await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
    expect(client.commands()).toEqual([]);
    app.unmount();
  }
});

it('closes the Director screen on Ctrl+C while an answer is being saved', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
  app.stdin.write('draft answer');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('draft answer'));
  client.submit.mockImplementationOnce(() => new Promise<never>(() => {}));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.submit).toHaveBeenCalledOnce());
  expect(app.lastFrame()).toContain('draft answer');

  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.submit).toHaveBeenCalledOnce();
});

it('clears a Director consultation draft on Ctrl+C and keeps discussing the same question', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
  app.stdin.write(TAB);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('› Discuss this question'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Discussing question'));
  app.stdin.write('consult draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('consult draft'));

  app.stdin.write(CTRL_C);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.discussionPlaceholder', 'en'));
    expect(app.lastFrame()).not.toContain('consult draft');
  });
  expect(onExit).not.toHaveBeenCalled();
  expect(client.commands()).toEqual([]);

  app.stdin.write('next consult');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('next consult'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(client.commands()).toEqual([{
    kind: 'message', text: expect.stringMatching(new RegExp(`${item.inquiry.question.id}[\\s\\S]*next consult$`, 'u')),
  }]));
});

it('keeps the Director conversation draft when an answer draft is cleared and the question dialogs close', async () => {
  const item = humanInquiry();
  const client = new ManagerClientDouble({ items: [item] });
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit: vi.fn() }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('conversation draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('conversation draft'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(item.inquiry.question.body));
  app.stdin.write('answer draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('answer draft'));

  app.stdin.write(CTRL_C);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.answerPrompt', 'en'));
    expect(app.lastFrame()).not.toContain('answer draft');
  });
  app.stdin.write(ESC);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write(ESC);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('conversation draft'));
});

it('closes the Director screen on Ctrl+C from the inquiry list with a hidden draft', async () => {
  const client = new ManagerClientDouble({ items: [humanInquiry()] });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('hidden draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('hidden draft'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Export goal'));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([]);
  app.unmount();
});

it('closes the Director screen on Ctrl+C from the inventory with a hidden draft', async () => {
  const client = new ManagerClientDouble();
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  app.stdin.write('hidden draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('hidden draft'));
  app.stdin.write(GOAL_MENU);
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.inventory.goals', 'en')));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([]);
  app.unmount();
});

it('closes the Director screen on Ctrl+C from proposals with a hidden draft', async () => {
  const proposals = proposalClient();
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client: proposals.client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  app.stdin.write('hidden draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('hidden draft'));
  app.stdin.write('\x10');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(proposals.pending.summary.objective));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(proposals.client.commands()).toEqual([]);
  app.unmount();
});

it('closes the Director screen on Ctrl+C from goal deletion confirmation with a hidden draft', async () => {
  const goalId = '550e8400-e29b-41d4-a716-446655440000';
  const managerId = conversationId({ kind: 'workspace', workspaceId: '550e8400-e29b-41d4-a716-446655440001' });
  const client = new ManagerClientDouble({
    items: [{
      kind: 'director_goal', managerId,
      goal: { id: goalId, repositoryDirectory: '/projects/draft', objective: 'Finish release',
        status: 'completed', executionStatus: 'active', awaitingHumanMerge: false },
    }],
    state: { conversationId: conversationId({ kind: 'daemon' }), assignment: { kind: 'daemon' },
      revision: 0, proposals: [], approvals: [], running: null, interrupted: false },
  });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  app.stdin.write('hidden draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('hidden draft'));
  app.stdin.write(GOAL_MENU);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Finish release'));
  app.stdin.write('d');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([]);
  app.unmount();
});

it('closes the Director screen on Ctrl+C from the batch goal deletion confirmation with a hidden draft', async () => {
  const managerId = conversationId({ kind: 'workspace', workspaceId: '550e8400-e29b-41d4-a716-446655440001' });
  const client = new ManagerClientDouble({
    items: [1, 2].map((index) => ({
      kind: 'director_goal' as const, managerId,
      goal: { id: `550e8400-e29b-41d4-a716-44665544000${index}`, repositoryDirectory: `/projects/batch-${index}`,
        objective: `Finish batch ${index}`, status: 'completed' as const, executionStatus: 'active' as const, awaitingHumanMerge: false },
    })),
    state: { conversationId: conversationId({ kind: 'daemon' }), assignment: { kind: 'daemon' },
      revision: 0, proposals: [], approvals: [], running: null, interrupted: false },
  });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  app.stdin.write('hidden draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('hidden draft'));
  app.stdin.write(GOAL_MENU);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Finish batch 1'));
  app.stdin.write(' ');
  app.stdin.write('d');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([]);
  app.unmount();
});

it('clears only the hidden Director draft on Ctrl+C after closing batch deletion confirmation and the inventory with Escape', async () => {
  const managerId = conversationId({ kind: 'workspace', workspaceId: '550e8400-e29b-41d4-a716-446655440001' });
  const client = new ManagerClientDouble({
    items: [{
      kind: 'director_goal', managerId,
      goal: { id: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/projects/batch',
        objective: 'Finish batch goal', status: 'completed', executionStatus: 'active', awaitingHumanMerge: false },
    }],
    state: { conversationId: conversationId({ kind: 'daemon' }), assignment: { kind: 'daemon' },
      revision: 0, proposals: [], approvals: [], running: null, interrupted: false },
  });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en')));
  app.stdin.write('hidden draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('hidden draft'));
  app.stdin.write(GOAL_MENU);
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Finish batch goal'));
  app.stdin.write(' ');
  app.stdin.write('d');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
  app.stdin.write(ESC);
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('manager.deleteConfirmation', 'en')));
  app.stdin.write(ESC);
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain('Goals · 1'));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('director.placeholder', 'en'));
    expect(app.lastFrame()).not.toContain('hidden draft');
  });
  expect(onExit).not.toHaveBeenCalled();
  expect(client.commands()).toEqual([]);
  app.unmount();
});

it('closes the Director screen on Ctrl+C from an operation request report with a hidden draft', async () => {
  const item: Extract<SnapshotValue, { kind: 'inquiry' }> = {
    kind: 'inquiry', inquiry: {
      target: { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: '/assigned' },
      objective: 'Confirm output',
      question: createInquiry({ kind: 'operation_request', body: 'Confirm writing the output' }),
    },
  };
  const client = new ManagerClientDouble({ items: [item] });
  const onExit = vi.fn();
  const app = render(createElement(DirectorView, { client, startedAt, lang: 'en', onExit }));
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Q&A(1)'));
  app.stdin.write('hidden draft');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('hidden draft'));
  app.stdin.write('\x12');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Confirm output'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Confirm writing the output'));
  app.stdin.write(CTRL_C);
  await vi.waitFor(() => expect(onExit).toHaveBeenCalledOnce());
  expect(client.commands()).toEqual([]);
  app.unmount();
});
