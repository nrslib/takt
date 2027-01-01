import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import {
  mount, promptFrame, waitFor, typeAndSubmit, showProposal, summaryA, managerConversationId,
  ENTER, ESC, UP, DOWN, QUESTION_MENU, GOAL_MENU, approveSummary, cwd, ManagerClientDouble,
} from './manager-tui-fixtures.js';
import { getLabel } from '../../shared/i18n/index.js';
import { createInquiry } from '../../infra/goals/inquiry.js';
import type { SnapshotItem } from '../../features/manager/conversationPort.js';

const CTRL_C = '\x03';
const CTRL_D = '\x04';
const CTRL_P = '\x10';
const TAB = '\t';
const BACKSPACE = '\x7f';

const inquiry = (options?: string[]): Extract<SnapshotItem, { kind: 'inquiry' }> => ({
  kind: 'inquiry',
  inquiry: {
    target: { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: cwd },
    objective: 'Answer goal',
    question: createInquiry({ body: 'Choose output', ...(options === undefined ? {} : { options }) }),
  },
});

const operationInquiry = (): Extract<SnapshotItem, { kind: 'inquiry' }> => ({
  kind: 'inquiry',
  inquiry: {
    target: { goalId: '550e8400-e29b-41d4-a716-446655440000', repositoryDirectory: cwd },
    objective: 'Confirm operation',
    question: createInquiry({ kind: 'operation_request', body: 'Run the operation' }),
  },
});

const goal = (): Extract<SnapshotItem, { kind: 'goal' }> => ({
  kind: 'goal',
  goal: {
    awaitingHumanMerge: false,
    id: '550e8400-e29b-41d4-a716-446655440000',
    objective: 'Control goal',
    status: 'created',
    executionStatus: 'active',
    repositoryDirectory: cwd,
  },
});

const finishedGoal = (): Extract<SnapshotItem, { kind: 'goal' }> => ({
  kind: 'goal',
  goal: {
    awaitingHumanMerge: false,
    id: '550e8400-e29b-41d4-a716-446655440000',
    objective: 'Finished goal',
    status: 'completed',
    executionStatus: 'active',
    repositoryDirectory: cwd,
  },
});

function mountWith(items: Exclude<SnapshotItem, { kind: 'state' | 'remove' }>[]) {
  const client = new ManagerClientDouble();
  client.change({ items: [...client.getSnapshot().items, ...items] });
  return mount('en', client);
}

it.each(['/help', '/make-goal extra', '説明 /make-goal', '> /make-goal', '`/make-goal`', '~~~\n/make-goal\n~~~', '```\n/make-goal\n```', '```\n/make-goal', '````\n```\n/make-goal\n```\n````', '/go', '  /go  ', '/go extra', '/answer ID', '/pause ID', '/resume ID', '/abort ID', '/goal', '> /go', '説明 /go', '\x60\x60\x60\n/go\n\x60\x60\x60'])(
  'sends slash and quoted input unchanged as a message: %j', async (text) => {
    const context = mount();
    await typeAndSubmit(context, text);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text }]));
    expect(context.app.lastFrame()).not.toMatch(/Queued messages|送信待ち/u);
  });

it.each(['separate CR', 'character with CR', 'character with LF', 'character with CRLF'])(
  'submits exactly one message after character input with %s', async (delivery) => {
    const context = mount();
    context.app.stdin.write('a');
    context.app.stdin.write('b');
    if (delivery === 'separate CR') { context.app.stdin.write('c'); context.app.stdin.write(ENTER); }
    else context.app.stdin.write('c' + (delivery.endsWith('CRLF') ? '\r\n' : delivery.endsWith('LF') ? '\n' : '\r'));
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'abc' }]));
    expect(promptFrame(context)).not.toContain('abc');
  });

it.each(['bracketed', 'unbracketed', 'separate Enter'] as const)('submits a long %s paste once without shortening it', async (delivery) => {
  const context = mount();
  const text = '長い貼り付け本文'.repeat(180) + '末尾';
  if (delivery === 'bracketed') context.app.stdin.write('\x1b[200~' + text + '\x1b[201~');
  else context.app.stdin.write(text + (delivery === 'unbracketed' ? '\r' : ''));
  if (delivery !== 'unbracketed') {
    await waitFor(() => expect(promptFrame(context)).toContain('末尾'));
    context.app.stdin.write(ENTER);
  }
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text }]));
});

it.each(['\n', '\r'])('keeps a bracketed paste containing %j as an unsent draft until an outside Enter', async (separator) => {
  const context = mount();
  const text = 'first' + separator + 'second';
  context.app.stdin.write('\x1b[200~' + text + '\x1b[201~');
  await waitFor(() => expect(promptFrame(context)).toContain('second'));
  expect(context.client.submit).not.toHaveBeenCalled();
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'first\nsecond' }]));
});

it('keeps Ctrl+A, Ctrl+E, Ctrl+K and cursor editing in the conversation draft', async () => {
  const context = mount('ja');
  context.app.stdin.write('あいう');
  await waitFor(() => expect(promptFrame(context)).toContain('あいう'));
  context.app.stdin.write('\x01');
  context.app.stdin.write('前');
  context.app.stdin.write('\x05');
  context.app.stdin.write('後');
  await waitFor(() => expect(promptFrame(context)).toContain('前あいう後'));
  context.app.stdin.write('\x01');
  context.app.stdin.write('\x1b[C');
  context.app.stdin.write('\x0b');
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: '前' }]));
});

it('keeps an unsent draft and Shift+Enter newline across completion of the active operation', async () => {
  const context = mount();
  const operationId = randomUUID();
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: { operationId, kind: 'message' } } });
  context.app.stdin.write('first');
  context.app.stdin.write('\x1b[13;2u');
  context.app.stdin.write('second');
  await waitFor(() => expect(promptFrame(context)).toContain('second'));
  expect(context.client.submit).not.toHaveBeenCalled();
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: null } });
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'first\nsecond' }]));
});

it.each(['message', 'approve_summary'] as const)('never resends input rejected while a %s operation is running', async (kind) => {
  const context = mount();
  const operationId = randomUUID();
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: { operationId, kind } } });
  context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message: getLabel('manager.conversation.queue_full', 'en') });
  await typeAndSubmit(context, 'Rejected input');
  await waitFor(() => expect(context.app.lastFrame()?.replace(/\s+/gu, '')).toContain(getLabel('manager.conversation.queue_full', 'en').replace(/\s+/gu, '')));
  context.app.stdin.write('Unsent draft');
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: null } });
  await waitFor(() => expect(promptFrame(context)).toContain('Unsent draft'));
  await context.client.refresh();
  expect(context.client.commands()).toEqual([{ kind: 'message', text: 'Rejected input' }]);
  expect(context.app.lastFrame()).not.toMatch(/Queued messages|送信待ち/u);
});

it.each(['', '/'])('aborts only the authoritative running operation on Escape with draft %j', async (draft) => {
  const context = mount();
  const operationId = randomUUID();
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: { operationId, kind: 'message' } } });
  await waitFor(() => expect(context.app.lastFrame()).toContain('Working'));
  if (draft !== '') {
    context.app.stdin.write(draft);
    await waitFor(() => expect(promptFrame(context)).toContain('❯ ' + draft));
  }
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'abort_turn', operationId }]));
  expect(context.onExit).not.toHaveBeenCalled();
});

it.each(['message', 'approve_summary'] as const)('detaches on Ctrl+C during %s without sending abort_turn', async (kind) => {
  const context = mount();
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: { operationId: randomUUID(), kind } } });
  context.app.stdin.write('\x03');
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  context.app.unmount();
  expect(context.client.close).toHaveBeenCalledOnce();
  expect(context.client.submit).not.toHaveBeenCalled();
});

it.each([
  ['text', '書きかけの文章'],
  ['spaces only', '   '],
  ['newline only', '\n'],
  ['multiline', 'first line\nsecond line'],
  ['image display only', '[Image #1]'],
] as const)('clears the manager conversation draft on Ctrl+C for %s without leaving or sending', async (_name, draft) => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  if (draft === '\n') context.app.stdin.write('\x1b[13;2u');
  else if (draft.startsWith(' ') || draft.includes('\n')) context.app.stdin.write('\x1b[200~' + draft + '\x1b[201~');
  else context.app.stdin.write(draft);
  await waitFor(() => expect(promptFrame(context)).not.toContain('Discuss your goal'));

  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(context.onExit).not.toHaveBeenCalled();
  });
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('lets the manager keep typing after Ctrl+C clears the draft', async () => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('half-written');
  await waitFor(() => expect(promptFrame(context)).toContain('half-written'));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('next message');
  await waitFor(() => expect(promptFrame(context)).toContain('next message'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'next message' }]));
});

it('closes the manager screen on Ctrl+C when the conversation draft is empty', async () => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('keeps sent history for Up after Ctrl+C clears the draft and closes slash completions', async () => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  await typeAndSubmit(context, 'remembered message');
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'remembered message' }]));
  context.app.stdin.write('/');
  await waitFor(() => expect(context.app.lastFrame()).toContain('/make-goal'));

  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(context.app.lastFrame()).not.toContain('/make-goal');
  });
  expect(context.onExit).not.toHaveBeenCalled();
  context.app.stdin.write(UP);
  await waitFor(() => expect(promptFrame(context)).toContain('remembered message'));
});

it.each([
  { label: 'a command typed under the proposal', before: '', after: '/ma' },
  { label: 'a draft older than the proposal', before: 'next message', after: '' },
])('keeps a displayed proposal when Ctrl+C clears $label', async ({ before, after }) => {
  const context = mount();
  if (before !== '') {
    context.app.stdin.write(before);
    await waitFor(() => expect(promptFrame(context)).toContain(before));
  }
  await showProposal(context);
  if (after !== '') {
    context.app.stdin.write(after);
    await waitFor(() => expect(promptFrame(context)).toContain(after));
  }

  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(promptFrame(context)).not.toContain(before + after));
  await new Promise<void>((resolve) => setTimeout(resolve, 50));
  expect(context.client.commands()).toEqual([]);
  expect(context.onExit).not.toHaveBeenCalled();

  approveSummary(context);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
  ]));
});

it('resets a navigated proposal action when Ctrl+C clears a command draft', async () => {
  const context = mount();
  await showProposal(context);
  context.app.stdin.write(CTRL_P);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', 'en')));
  context.app.stdin.write('/ver');
  await waitFor(() => expect(promptFrame(context)).toContain('/ver'));
  context.app.stdin.write(UP);

  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).not.toContain('/ver');
    expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', 'en'));
  });
  expect(context.client.commands()).toEqual([]);
  expect(context.onExit).not.toHaveBeenCalled();

  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
  ]));
  expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.issueQuestion', 'en'));
});

it('keeps the saved proposal when /ma is deleted with Backspace like ordinary text', async () => {
  const context = mount();
  await showProposal(context);
  const pending = context.client.getSnapshot().state!.proposals;
  context.app.stdin.write('/ma');
  await waitFor(() => expect(promptFrame(context)).toContain('/ma'));
  expect(context.client.commands()).toEqual([]);

  context.app.stdin.write(BACKSPACE);
  context.app.stdin.write(BACKSPACE);
  context.app.stdin.write(BACKSPACE);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  expect(context.client.commands()).toEqual([]);
  expect(context.client.getSnapshot().state!.proposals).toEqual(pending);
  expect(context.onExit).not.toHaveBeenCalled();
});

it('leaves the manager screen on the second Ctrl+C after clearing the draft', async () => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('cleared draft');
  await waitFor(() => expect(promptFrame(context)).toContain('cleared draft'));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  expect(context.onExit).not.toHaveBeenCalled();

  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('does not exit or change a manager draft on Ctrl+D', async () => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('keep this draft');
  await waitFor(() => expect(promptFrame(context)).toContain('keep this draft'));
  context.app.stdin.write(CTRL_D);
  await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
  expect(context.onExit).not.toHaveBeenCalled();
  expect(promptFrame(context)).toContain('keep this draft');
  expect(context.client.submit).not.toHaveBeenCalled();
});

it.each(['message', 'approve_summary'] as const)('clears a manager draft during %s without aborting the turn', async (kind) => {
  const context = mount();
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: { operationId: randomUUID(), kind } } });
  await waitFor(() => expect(context.app.lastFrame()).toContain('Working'));
  context.app.stdin.write('next draft');
  await waitFor(() => expect(promptFrame(context)).toContain('next draft'));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('next draft');
    expect(context.app.lastFrame()).toContain('Working');
  });
  expect(context.onExit).not.toHaveBeenCalled();
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('clears an inquiry answer draft on Ctrl+C and keeps the answer field open', async () => {
  const item = inquiry(['CSV', 'JSON']);
  const context = mountWith([item]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain('Enter your answer'));
  context.app.stdin.write('draft answer');
  await waitFor(() => expect(promptFrame(context)).toContain('draft answer'));

  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Enter your answer');
    expect(promptFrame(context)).not.toContain('draft answer');
  });
  expect(context.onExit).not.toHaveBeenCalled();
  expect(context.client.submit).not.toHaveBeenCalled();

  context.app.stdin.write('next answer');
  await waitFor(() => expect(promptFrame(context)).toContain('next answer'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{
    kind: 'answer_question', target: item.inquiry.target, questionId: item.inquiry.question.id, answer: { text: 'next answer' },
  }]));
});

it('closes the manager screen on Ctrl+C when the answer draft is empty', async () => {
  const context = mountWith([inquiry(['CSV', 'JSON'])]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain('Enter your answer'));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('closes the manager screen on Ctrl+C while an answer is being saved', async () => {
  const item = inquiry(['CSV', 'JSON']);
  const context = mountWith([item]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain('Enter your answer'));
  context.app.stdin.write('draft answer');
  await waitFor(() => expect(promptFrame(context)).toContain('draft answer'));
  context.client.submit.mockImplementationOnce(() => new Promise<never>(() => {}));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.submit).toHaveBeenCalledOnce());
  expect(promptFrame(context)).toContain('draft answer');

  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).toHaveBeenCalledOnce();
});

it('clears a question consultation draft on Ctrl+C and keeps discussing the same question', async () => {
  const item = inquiry(['CSV', 'JSON']);
  const context = mountWith([item]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain('Enter your answer'));
  context.app.stdin.write(TAB);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.discussionPlaceholder', 'en')));
  expect(context.app.lastFrame()).toContain('Discussing question');
  context.app.stdin.write('consult draft');
  await waitFor(() => expect(promptFrame(context)).toContain('consult draft'));

  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).toContain(getLabel('manager.discussionPlaceholder', 'en'));
    expect(promptFrame(context)).not.toContain('consult draft');
  });
  expect(context.onExit).not.toHaveBeenCalled();
  expect(context.client.submit).not.toHaveBeenCalled();

  context.app.stdin.write('next consult');
  await waitFor(() => expect(promptFrame(context)).toContain('next consult'));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{
    kind: 'message', text: expect.stringMatching(new RegExp(`${item.inquiry.question.id}[\\s\\S]*next consult$`, 'u')),
  }]));
});

it('closes the manager screen on Ctrl+C when the consultation draft is empty', async () => {
  const context = mountWith([inquiry(['CSV', 'JSON'])]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain('Enter your answer'));
  context.app.stdin.write(TAB);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain(getLabel('manager.discussionPlaceholder', 'en')));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('keeps the conversation draft separate when Ctrl+C clears an answer draft', async () => {
  const context = mountWith([inquiry(['CSV', 'JSON'])]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write('conversation draft');
  await waitFor(() => expect(promptFrame(context)).toContain('conversation draft'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(promptFrame(context)).toContain('Enter your answer'));
  context.app.stdin.write('answer draft');
  await waitFor(() => expect(promptFrame(context)).toContain('answer draft'));

  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Enter your answer');
    expect(promptFrame(context)).not.toContain('answer draft');
  });
  expect(context.app.lastFrame()).not.toContain('conversation draft');

  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(promptFrame(context)).toContain('conversation draft'));
});

it('closes on Ctrl+C from the inquiry list with a hidden conversation draft', async () => {
  const context = mountWith([inquiry(['CSV', 'JSON'])]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('closes on Ctrl+C from Epics with a hidden conversation draft', async () => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.app.stdin.write('\x14');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.epics.listTitle', 'en')));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
});

it('closes on Ctrl+C from abort confirmation with a hidden conversation draft', async () => {
  const context = mountWith([goal()]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Ongoing 1'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.goal', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.goalActions.abort', 'en')));
  context.app.stdin.write(DOWN);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.abortConfirmation', 'en')));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('closes on Ctrl+C from the manager batch deletion confirmation with a hidden conversation draft', async () => {
  const context = mountWith([finishedGoal()]);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Finished goal'));
  context.app.stdin.write(' ');
  context.app.stdin.write('d');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.commands()).toEqual([]);
  expect(context.client.submit).not.toHaveBeenCalled();
});

it.each(['hidden draft', ''])('closes on Ctrl+C from the manager batch deletion confirmation after the goal list empties (draft %j)', async (draft) => {
  const context = mountWith([finishedGoal()]);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  if (draft !== '') {
    context.app.stdin.write(draft);
    await waitFor(() => expect(promptFrame(context)).toContain(draft));
  }
  context.app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Finished goal'));
  context.app.stdin.write(' ');
  context.app.stdin.write('d');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
  context.client.change({ items: context.client.getSnapshot().items.filter((item) => item.kind !== 'goal') });
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.selectionTitles.goal', 'en')));
  expect(context.app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en'));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.commands()).toEqual([]);
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('keeps the hidden manager draft unchanged when pasting during a batch deletion confirmation', async () => {
  const context = mountWith([finishedGoal()]);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Finished goal'));
  context.app.stdin.write(' ');
  context.app.stdin.write('d');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
  context.client.change({ items: context.client.getSnapshot().items.filter((item) => item.kind !== 'goal') });
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.selectionTitles.goal', 'en')));
  context.app.stdin.write('\x1b[200~pasted during confirmation\x1b[201~');
  await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.deleteConfirmation', 'en')));
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  expect(promptFrame(context)).not.toContain('pasted during confirmation');
});

it('clears only the hidden manager draft on Ctrl+C after closing batch deletion confirmation and the goal list with Escape', async () => {
  const context = mountWith([finishedGoal()]);
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Finished goal'));
  context.app.stdin.write(' ');
  context.app.stdin.write('d');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.deleteConfirmation', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.selectionTitles.goal', 'en')));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).toContain('Discuss your goal');
    expect(promptFrame(context)).not.toContain('hidden draft');
  });
  expect(context.onExit).not.toHaveBeenCalled();
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('closes on Ctrl+C from an operation request report with a hidden conversation draft', async () => {
  const context = mountWith([operationInquiry()]);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.app.stdin.write(QUESTION_MENU);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('Run the operation'));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.submit).not.toHaveBeenCalled();
});

it.each([
  { createIssue: false, action: 'skipping' },
  { createIssue: true, action: 'creating' },
])('closes on Ctrl+C from the Issue confirmation with a hidden conversation draft ($action the Issue)', async ({ createIssue }) => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.client.proposal(summaryA, 4);
  await waitFor(() => expect(context.app.lastFrame()).toContain(summaryA.objective));
  context.app.stdin.write(CTRL_P);
  const idleHint = getLabel('manager.summaryInputHint', 'en').replace(/\s+/gu, '');
  await waitFor(() => expect(context.app.lastFrame()!.replace(/\s+/gu, '')).toContain(idleHint));
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.issueQuestion', 'en')));
  if (createIssue) context.app.stdin.write(UP);
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.commands()).toEqual([]);
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('closes on Ctrl+C from the Issue confirmation without a conversation draft', async () => {
  const context = mount();
  await showProposal(context);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.issueQuestion', 'en')));
  context.app.stdin.write(CTRL_C);
  await waitFor(() => expect(context.onExit).toHaveBeenCalledOnce());
  expect(context.client.commands()).toEqual([]);
  expect(context.client.submit).not.toHaveBeenCalled();
});

it('clears only the hidden draft on Ctrl+C after returning from the Issue confirmation with Escape', async () => {
  const context = mount();
  await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  context.app.stdin.write('hidden draft');
  await waitFor(() => expect(promptFrame(context)).toContain('hidden draft'));
  context.client.proposal(summaryA, 4);
  await waitFor(() => expect(context.app.lastFrame()).toContain(summaryA.objective));
  const pending = context.client.getSnapshot().state!.proposals[0]!;
  context.app.stdin.write(CTRL_P);
  const idleHint = getLabel('manager.summaryInputHint', 'en').replace(/\s+/gu, '');
  await waitFor(() => expect(context.app.lastFrame()!.replace(/\s+/gu, '')).toContain(idleHint));
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.issueQuestion', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => {
    expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.issueQuestion', 'en'));
    expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', 'en'));
  });

  context.app.stdin.write(CTRL_C);
  await waitFor(() => {
    expect(promptFrame(context)).not.toContain('hidden draft');
    expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', 'en'));
  });
  expect(context.onExit).not.toHaveBeenCalled();
  expect(context.client.commands()).toEqual([]);
  expect(context.client.submit).not.toHaveBeenCalled();
  expect(context.client.getSnapshot().state!.proposals).toEqual([pending]);

  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
  ]));
});

it('does not queue a summary instruction rejected by queue capacity or approve a later arriving summary', async () => {
  const context = mount();
  const operationId = randomUUID();
  context.client.change({ state: { ...context.client.getSnapshot().state!, running: { operationId, kind: 'message' } } });
  context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message: getLabel('manager.conversation.queue_full', 'en') });
  await typeAndSubmit(context, '/make-goal');
  await waitFor(() => expect(context.app.lastFrame()?.replace(/\s+/gu, '')).toContain(getLabel('manager.conversation.queue_full', 'en').replace(/\s+/gu, '')));
  await showProposal(context, summaryA, 5);
  await waitFor(() => expect(context.client.refresh).toHaveBeenCalled());
  expect(context.client.commands()).toEqual([{ kind: 'message', text: getLabel('manager.goSummaryRequest', 'en'), display: false, requestProposal: true }]);
  approveSummary(context);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: getLabel('manager.goSummaryRequest', 'en'), display: false, requestProposal: true },
    { kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 5, conversationId: managerConversationId },
  ]));
});
