import { randomUUID } from 'node:crypto';
import { conversationId } from '../../infra/conversations/identity.js';
import { expect, it } from 'vitest';
import stringWidth from 'string-width';
import { ManagerClientDouble, mount, showProposal, waitFor, summaryA, managerConversationId, approveSummary, promptFrame, ENTER, UP, DOWN } from './manager-tui-fixtures.js';
import { getLabel } from '../../shared/i18n/index.js';

it.each(['ja', 'en'] as const)('shows the status line and assignment without sending a provider request in %s', async (lang) => {
  const context = mount(lang);
  await waitFor(() => {
    expect(context.app.lastFrame()).toContain('manager-repository');
    expect(context.app.lastFrame()!.split('\n').at(-1)).toContain(getLabel('manager.counts', lang, { goals: '0', awaiting: '0', questions: '0' }));
  });
  expect(context.client.submit).not.toHaveBeenCalled();
});

it.each([40, 80])('keeps Japanese guidance and the status line within %i columns', async (width) => {
  const context = mount('ja');
  Object.defineProperty(context.app.stdout, 'columns', { configurable: true, value: width });
  context.app.stdout.emit('resize');
  await waitFor(() => {
    const frame = context.app.lastFrame()!;
    for (const line of promptFrame(context).split('\n')) expect(stringWidth(line)).toBeLessThanOrEqual(width);
    expect(frame.replace(/\s+/gu, '')).toContain(getLabel('manager.inputHint', 'ja').replace(/\s+/gu, ''));
    const heading = getLabel('manager.assignmentHeading', 'ja', { name: 'manager-repository' });
    const details = getLabel('manager.counts', 'ja', { goals: '0', awaiting: '0', questions: '0' });
    expect(frame.split('\n').slice(width === 40 ? -2 : -1)).toEqual(width === 40 ? [heading, details] : [`${heading} | ${details}`]);
  });
});

it.each(['ja', 'en'] as const)('shows key guidance followed by one status line at width 120 in %s', async (lang) => {
  const context = mount(lang);
  Object.defineProperty(context.app.stdout, 'columns', { configurable: true, value: 120 });
  context.app.stdout.emit('resize');
  await waitFor(() => {
    const rows = context.app.lastFrame()!.split('\n');
    const end = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
    expect(end).toBeGreaterThan(0);
    const footer = rows.slice(end + 1).map((row) => row.trimEnd()).filter(Boolean);
    expect(footer).toEqual([
      getLabel('manager.inputHint', lang),
      [getLabel('manager.assignmentHeading', lang, { name: 'manager-repository' }),
        getLabel('manager.counts', lang, { goals: '0', awaiting: '0', questions: '0' })].join(' | '),
    ]);
    expect(rows.slice(0, end + 1).join('\n')).not.toContain('manager-repository');
    expect(rows.join('\n')).not.toContain('/make-goal');
    expect(rows.join('\n')).toContain(lang === 'ja' ? '^T Epic' : '^T Epics');
    expect(rows.join('\n')).toContain(lang === 'ja' ? '^P ゴール案' : '^P Proposals');
  });
});

it.each(['ja', 'en'] as const)('shows approval guidance above the status line in %s', async (lang) => {
  const context = mount(lang);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.counts', lang, { goals: '0', awaiting: '0', questions: '0' })));
  await showProposal(context);
  await waitFor(() => {
    expect(context.app.lastFrame()).toContain(summaryA.objective);
    const footer = promptFrame(context).split('╰').at(-1)!;
    expect(footer!.replace(/\s/gu, '')).toContain(getLabel('manager.summaryInputHint', lang).replace(/\s/gu, ''));
    expect(footer).not.toMatch(/\/make-goal\b/u);
  });
});

it.each(['ja', 'en'] as const)('wraps guidance only between whole key items at width 80 in %s', async (lang) => {
  const context = mount(lang);
  Object.defineProperty(context.app.stdout, 'columns', { configurable: true, value: 80 });
  context.app.stdout.emit('resize');
  const items = lang === 'ja'
    ? ['Enter 送信', 'Shift+Enter 改行', 'Esc 中断', '^P ゴール案', '^R 問い合わせ', '^G ゴール', '^T Epic', '^C 終了']
    : ['Enter Send', 'Shift+Enter Newline', 'Esc Interrupt', '^P Proposals', '^R Inquiries', '^G Goals', '^T Epics', '^C Exit'];
  await waitFor(() => {
    const rows = context.app.lastFrame()!.split('\n');
    const end = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
    expect(end).toBeGreaterThan(0);
    const hints = rows.slice(end + 1).map((row) => row.trim()).filter(Boolean);
    expect(hints.at(-1)).toContain(getLabel('manager.counts', lang, { goals: '0', awaiting: '0', questions: '0' }));
    expect(hints.slice(0, -1).flatMap((row) => row.split(/ {2,}/u))).toEqual(items);
    for (const row of promptFrame(context).split('\n')) expect(stringWidth(row)).toBeLessThanOrEqual(80);
  });
});

const completionRows = (frame: string): string[] => frame.split('\n').filter((row) => /^(?:❯| ) \/\S+/u.test(row));

it.each(['ja', 'en'] as const)('explains single and batch Manager proposal creation below the input at width 80 in %s', async (lang) => {
  const context = mount(lang);
  Object.defineProperty(context.app.stdout, 'columns', { configurable: true, value: 80 });
  context.app.stdout.emit('resize');
  context.app.stdin.write('/');
  await waitFor(() => {
    const frame = context.app.lastFrame()!;
    const candidates = completionRows(frame);
    expect(candidates.map((row) => row.match(/\/\S+/u)?.[0])).toEqual(['/make-goal', '/make-goals', '/verify', '/clear']);
    expect(candidates[0]).toMatch(lang === 'ja' ? /[1１]\s*件/u : /\b(one|single)\b/iu);
    expect(candidates[1]).toMatch(lang === 'ja' ? /まとめて.*新規|新規.*まとめて/u : /batch.*new|new.*batch/iu);
    expect(candidates[2]).toContain(getLabel('interactive.commands.verify', lang));
    expect(candidates[3]).toContain(getLabel('manager.clearDescription', lang));
    const rows = frame.split('\n');
    const promptEnd = rows.map((row) => row.startsWith('╰')).lastIndexOf(true);
    const candidate = rows.indexOf(candidates[0]!);
    expect(candidate).toBe(promptEnd + 1);
    expect(rows.slice(candidate, candidate + candidates.length)).toEqual(candidates);
    expect(rows[candidate + candidates.length]).toContain('Enter');
    for (const row of promptFrame(context).split('\n')) expect(stringWidth(row)).toBeLessThanOrEqual(80);
  });
  expect(context.client.submit).not.toHaveBeenCalled();
});

it.each([{ text: '/make-goal', mode: 'single' }, { text: '/make-goals', mode: 'batch' }] as const)(
  'completes $text with Tab and submits the $mode mode on Enter', async ({ text, mode }) => {
    const context = mount();
    context.app.stdin.write('/ma');
    await waitFor(() => expect(completionRows(context.app.lastFrame()!).map((row) => row.match(/\/\S+/u)?.[0]))
      .toEqual(['/make-goal', '/make-goals']));
    if (mode === 'batch') context.app.stdin.write(DOWN);
    await waitFor(() => expect(completionRows(context.app.lastFrame()!).find((row) => row.startsWith('❯'))).toContain(`❯ ${text}  `));
    context.app.stdin.write('\t');
    await waitFor(() => {
      const rows = context.app.lastFrame()!.split('\n');
      expect(rows.some((row) => row.replace(/│/gu, '').trim() === `❯ ${text}`)).toBe(true);
      expect(completionRows(context.app.lastFrame()!)).toEqual([]);
    });
    expect(context.client.submit).not.toHaveBeenCalled();
    context.app.stdin.write('\r');
    await waitFor(() => expect(context.client.commands()).toEqual([
      expect.objectContaining({ kind: 'message', requestProposal: true, goalProposalRequest: { mode } }),
    ]));
  });

it.each(['/xyz', 'こんにちは', '説明 /ma', '> /ma', '`/ma`', '~~~\n/ma\n~~~'])('keeps %j as a draft without slash candidates', async (text) => {
  const context = mount();
  context.app.stdin.write('\x1b[200~' + text + '\x1b[201~');
  await waitFor(() => expect(context.app.lastFrame()).toContain(text.split('\n')[0]!));
  expect(completionRows(context.app.lastFrame()!)).toEqual([]);
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('hides Manager proposal commands with Escape and restores them after narrowing the same draft', async () => {
  const context = mount();
  context.app.stdin.write('/');
  await waitFor(() => expect(completionRows(context.app.lastFrame()!).map((row) => row.match(/\/\S+/u)?.[0]))
    .toEqual(['/make-goal', '/make-goals', '/verify', '/clear']));
  context.app.stdin.write('\x1b[27u');
  await waitFor(() => expect(completionRows(context.app.lastFrame()!)).toEqual([]));
  context.app.stdin.write('m');
  await waitFor(() => expect(completionRows(context.app.lastFrame()!).map((row) => row.match(/\/\S+/u)?.[0]))
    .toEqual(['/make-goal', '/make-goals']));
  expect(context.client.submit).not.toHaveBeenCalled();
});

async function confirmVisibleProposal(context: ReturnType<typeof mount>): Promise<void> {
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.issueQuestion', 'en')));
  context.app.stdin.write(ENTER);
}

it.each(['reading', 'incomplete'] as const)('never approves a displayed proposal while the same read is %s', async (readStatus) => {
  const context = mount();
  await showProposal(context);
  context.client.change({ readStatus });
  approveSummary(context);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.' + readStatus, 'en')));
  expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.issueQuestion', 'en'));
  expect(context.client.submit).not.toHaveBeenCalled();
  context.client.change({ readStatus: 'complete' });
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.conversation.' + readStatus, 'en')));
  await confirmVisibleProposal(context);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]));
});

it('keeps the same screen and proposal while disconnected, then enables approval only after the new complete read', async () => {
  const context = mount();
  await showProposal(context);
  context.client.change({ connection: 'disconnected', readStatus: 'incomplete' });
  approveSummary(context);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.disconnected', 'en')));
  expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.issueQuestion', 'en'));
  expect(context.client.submit).not.toHaveBeenCalled();
  context.client.change({ connection: 'connected', readStatus: 'reading' });
  approveSummary(context);
  expect(context.client.submit).not.toHaveBeenCalled();
  context.client.change({ readStatus: 'complete' });
  await waitFor(() => {
    expect(context.app.lastFrame()).not.toContain(getLabel('manager.conversation.reading', 'en'));
    expect(context.app.lastFrame()).not.toContain(getLabel('manager.conversation.incomplete', 'en'));
  });
  await confirmVisibleProposal(context);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]));
});

it('displays the interruption state and preserves the conversation identity while accepting a new message', async () => {
  const client = new ManagerClientDouble();
  const conversationId = client.getSnapshot().state!.conversationId;
  client.change({ state: { ...client.getSnapshot().state!, interrupted: true } });
  const context = mount('en', client);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.interrupted', 'en')));
  context.app.stdin.write('Continue after restart\r');
  await waitFor(() => expect(client.commands()).toEqual([{ kind: 'message', text: 'Continue after restart' }]));
  expect(client.getSnapshot().state?.conversationId).toBe(conversationId);
});

it.each(['ja', 'en'] as const)('projects new notices once while preserving assignment and counts on the same screen in %s', async (lang) => {
  const context = mount(lang);
  const assignment = context.client.getSnapshot().items[0]!;
  context.client.change({ items: [assignment,
    { kind: 'display_event', event: { id: 'new', message: 'New work record' } },
  ] });
  await waitFor(() => expect(context.app.lastFrame()).toContain('New work record'));
  context.client.change({ items: [...context.client.getSnapshot().items] });
  await new Promise((resolve) => setTimeout(resolve, 550));
  expect(context.app.lastFrame()).not.toContain('Historical record');
  expect(context.app.lastFrame()!.match(/New work record/gu)).toHaveLength(1);
  expect(context.client.refresh).toHaveBeenCalled();
  const rows = context.app.lastFrame()!.split('\n');
  expect(rows.at(-1)).toBe([getLabel('manager.assignmentHeading', lang, { name: 'manager-repository' }),
    getLabel('manager.counts', lang, { goals: '0', awaiting: '0', questions: '0' })].join(' | '));
});

it('shows a failed read without replacing the prior complete data with an empty assignment', async () => {
  const context = mount();
  await showProposal(context, summaryA);
  context.client.change({ error: 'Read failed', readStatus: 'incomplete' });
  await waitFor(() => {
    expect(context.app.lastFrame()).toContain('Read failed');
    expect(context.app.lastFrame()).toContain(summaryA.objective);
    expect(context.app.lastFrame()).toContain('manager-repository');
  });
  context.client.change({ error: null, readStatus: 'complete' });
  expect((context.client.getSnapshot().state?.proposals[0] ?? null)?.summary).toEqual(summaryA);
});

it('follows a replacement assignment in the same mounted screen', async () => {
  const context = mount();
  const old = context.client.getSnapshot().state!;
  const workspaceId = randomUUID();
  context.client.change({ state: { ...old, assignment: { kind: 'workspace', workspaceId }, conversationId: conversationId({ kind: 'workspace', workspaceId }) },
    items: [{ kind: 'assignment', assignment: { kind: 'workspace', workspaceId, name: 'Current workspace',
      repositoryDirectories: ['/work/current-repository'] } }] });
  await waitFor(() => {
    expect(context.app.lastFrame()).toContain('current-repository');
    expect(context.app.lastFrame()).not.toContain('manager-repository');
  });
});
