import './helpers/manager-tui-input.js';
import './helpers/manager-tui-images.js';
import './helpers/manager-tui-startup.js';
import './helpers/manager-tui-selection.js';
import { randomUUID } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import { expect, it, vi } from 'vitest';

vi.mock('../features/interactive/clipboardImage.js', () => ({ readClipboardImage: vi.fn() }));
import { ConversationTransferReceiver } from '../features/manager/conversationTransferReceiver.js';
import { conversationTransferFrames } from '../features/daemon/conversationFrames.js';
import type { ConversationState } from '../features/manager/conversationPort.js';
import { getLabel } from '../shared/i18n/index.js';
import { toDisplayText } from '../features/tui/displayText.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { cwd, managerConversationId, mount, showProposal, summaryA, summaryB, waitFor, finish, ENTER, UP, DOWN, ESC, QUESTION_MENU, typeAndSubmit, approveSummary, promptFrame, ManagerClientDouble } from './helpers/manager-tui-fixtures.js';

function expectReplacementProposal(frame: string): void {
  const text = stripVTControlCharacters(frame);
  const confirmation = getLabel('manager.summary.confirmation', 'en');
  expect(text.split(confirmation)).toHaveLength(2);
  const dialogStart = text.lastIndexOf('╭', text.indexOf(confirmation));
  expect(dialogStart).toBeGreaterThan(0);
  const history = text.slice(0, dialogStart);
  expect(history.split(summaryA.objective)).toHaveLength(2);
  expect(history.split(summaryB.objective)).toHaveLength(2);
  const live = text.slice(dialogStart);
  expect(live).not.toContain(summaryA.objective);
  const heading = live.split('\n')[1]?.replace(/^│\s*|\s*│$/gu, '');
  expect(heading).toBe(summaryB.objective);
}

it.each(['disconnected', 'answered', 'pending', 'snapshot'] as const)(
  'recovers answer input after a missed result on %s recovery', async (recovery) => {
    const client = new ManagerClientDouble();
    const assignment = client.getSnapshot().items[0]!;
    const question = createInquiry({ body: 'Answer recovery question' });
    const target = { goalId: null, owner: { kind: 'repository' as const, repositoryDirectory: cwd } } as const;
    const inquiry = { kind: 'inquiry' as const, inquiry: { target, question } };
    client.change({ items: [assignment, inquiry] });
    const context = mount('en', client);
    await waitFor(() => expect(context.app.lastFrame()).toContain('Pending 1'));
    context.app.stdin.write(QUESTION_MENU);
    await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(promptFrame(context)).toContain('Enter your answer'));
    await typeAndSubmit(context, 'draft');
    await waitFor(() => expect(client.commands()).toEqual([
      { kind: 'answer_question', target, questionId: question.id, answer: { text: 'draft' } },
    ]));
    await client.operation();

    if (recovery === 'snapshot') {
      client.change({ readStatus: 'reading' });
      await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.reading', 'en')));
      client.change({ readStatus: 'complete', items: [assignment, inquiry] });
      await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.conversation.reading', 'en')));
    } else {
      client.change({ connection: 'disconnected', readStatus: 'incomplete' });
      await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.disconnected', 'en')));
    }
    if (recovery === 'answered' || recovery === 'pending') {
      client.change({ connection: 'connecting', readStatus: 'reading', items: [assignment] });
      await waitFor(() => {
        expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.reading', 'en'));
        expect(context.app.lastFrame()).toContain(question.body);
        expect(promptFrame(context)).toContain('draft');
      });
      client.change({ connection: 'connected', readStatus: 'complete',
        items: recovery === 'answered' ? [assignment] : [assignment, inquiry] });
    }

    if (recovery === 'answered') {
      await waitFor(() => {
        expect(promptFrame(context)).toContain('Discuss your goal');
        expect(context.app.lastFrame()).not.toContain(question.body);
      });
      await typeAndSubmit(context, 'next message');
      await waitFor(() => expect(client.commands().at(-1)).toEqual({ kind: 'message', text: 'next message' }));
    } else {
      context.app.stdin.write(' edited');
      await waitFor(() => expect(promptFrame(context)).toContain('draft edited'));
      context.app.stdin.write('\x1b[200~ pasted\x1b[201~');
      await waitFor(() => expect(promptFrame(context)).toContain('draft edited pasted'));
      if (recovery !== 'disconnected') {
        expect(context.app.lastFrame()).toContain(question.body);
        context.app.stdin.write(ENTER);
        await waitFor(() => expect(client.commands()).toEqual([
          { kind: 'answer_question', target, questionId: question.id, answer: { text: 'draft' } },
          { kind: 'answer_question', target, questionId: question.id, answer: { text: 'draft edited pasted' } },
        ]));
      } else {
        context.app.stdin.write(ESC);
        await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
        context.app.stdin.write(ESC);
        await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
        context.app.stdin.write(QUESTION_MENU);
        await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
        expect(client.commands()).toHaveLength(1);
      }
    }
  });

it('Given 送信応答を待つ TUI When 人が続けて発言する Then 両方送信し、会話ログに書かずに待機件数を表示する', async () => {
  const context = mount('ja');
  let accepted!: () => void;
  const firstId = randomUUID();
  context.client.submit.mockImplementationOnce((_command, onAccepted) => new Promise((resolve) => {
    accepted = () => { onAccepted?.(firstId); resolve({ kind: 'accepted', operationId: firstId }); };
  })).mockResolvedValueOnce({ kind: 'accepted', operationId: randomUUID(), queuedMessageCount: 1 });
  try {
    await typeAndSubmit(context, '最初の発言');
    await waitFor(() => expect(context.client.commands()).toHaveLength(1));
    await typeAndSubmit(context, '次の発言');
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'message', text: '最初の発言' }, { kind: 'message', text: '次の発言' },
    ]));
    context.client.change({ state: { ...context.client.getSnapshot().state!, running: { operationId: firstId, kind: 'message' }, queuedMessageCount: 1 } });
    await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.waiting', 'ja', { count: '1' })));
    expect(context.app.lastFrame()).not.toContain(getLabel('manager.conversation.busy', 'ja'));
    expect(context.app.lastFrame()!.replace(/\s+/gu, '')).not.toContain(
      getLabel('manager.conversation.queued', 'ja', { count: '1' }).replace(/\s+/gu, ''));
  } finally { accepted(); }
});

it.each(['ja', 'en'] as const)('shows queue capacity rejection in the submitting manager TUI (%s)', async (lang) => {
  const context = mount(lang);
  const message = getLabel('manager.conversation.queue_full', lang);
  context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message });
  await typeAndSubmit(context, 'capacity request');
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'capacity request' }]));
  await waitFor(() => expect(context.app.lastFrame()!.replace(/\s+/gu, '')).toContain(message.replace(/\s+/gu, '')));
  expect(context.app.lastFrame()).not.toContain(getLabel('manager.conversation.queued', lang, { count: '1' }));
});

it('shows a remote message once and avoids repeating its own accepted message', async () => {
  const context = mount();
  await waitFor(() => expect(context.app.lastFrame()).toContain('Discuss your goal'));
  const remote = { kind: 'user_message' as const, operationId: randomUUID(), message: 'Remote request sk-remote12345678' };
  context.client.output(remote); context.client.output(remote);
  await waitFor(() => expect(context.app.lastFrame()!.split('Remote request [REDACTED]')).toHaveLength(2));
  const local = 'Local request sk-local12345678';
  await typeAndSubmit(context, local);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: local }]));
  const operationId = await context.client.operation();
  context.client.output({ kind: 'user_message', operationId, message: local });
  await waitFor(() => {
    expect(context.app.lastFrame()!.split('Local request [REDACTED]')).toHaveLength(2);
    expect(context.app.lastFrame()!.split('Remote request [REDACTED]')).toHaveLength(2);
    expect(context.app.lastFrame()).not.toContain('sk-local12345678');
    expect(context.app.lastFrame()).not.toContain('sk-remote12345678');
  });
});

it.each(['ja', 'en'] as const)('creates a proposal from a conversation with /make-goal and registers after the default Issue choice in %s', async (lang) => {
  const context = mount(lang);
  await typeAndSubmit(context, 'Export the current data');
  await waitFor(() => expect(context.client.commands()).toHaveLength(1));
  await finish(context, 'Which output format should be used?');
  await typeAndSubmit(context, '/make-goal');
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'message', text: 'Export the current data' },
    expect.objectContaining({ kind: 'message', requestProposal: true, goalProposalRequest: { mode: 'single' } }),
  ]));
  await showProposal(context, summaryA, 5);
  await finish(context, 'Proposal ready');
  expect(context.app.lastFrame()!.replace(/\s/gu, '')).toContain(getLabel('manager.summaryInputHint', lang).replace(/\s/gu, ''));
  context.app.stdin.write(UP);
  context.app.stdin.write(DOWN);
  context.app.stdin.write(UP);
  expect(context.client.commands()).toHaveLength(2);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.issueQuestion', lang)));
  expect(context.client.commands()).toHaveLength(2);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands().at(-1)).toEqual({ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 5, conversationId: managerConversationId }));
});

it('selects and approves the next pending Manager proposal with Ctrl+P', async () => {
  const context = mount();
  await showProposal(context);
  const initial = context.client.getSnapshot().state!;
  const next = { ...initial.proposals[0]!, proposalId: randomUUID(), revision: 5, summary: summaryB };
  context.client.change({ state: { ...initial, revision: next.revision, proposals: [...initial.proposals, next] } });
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summaryNextHint', 'en')));
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', 'en')));
  context.app.stdin.write('\x10');
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', 'en')));
  context.app.stdin.write('\x10');
  await waitFor(() => expectReplacementProposal(context.app.lastFrame()!));

  approveSummary(context);

  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'approve_summary', conversationId: managerConversationId, proposalId: next.proposalId, revision: next.revision, createIssue: false },
  ]));
});

it.each(['automatic', 'selected', 'closed', 'removed'] as const)('uses only a current Ctrl+P selection for /verify (%s)', async (selection) => {
  const context = mount();
  await showProposal(context, summaryA, 3);
  const initial = context.client.getSnapshot().state!;
  const next = { ...initial.proposals[0]!, proposalId: randomUUID(), revision: 4,
    repositoryDirectory: '/test/other-repository', summary: summaryB };
  context.client.change({ state: { ...initial, revision: next.revision, proposals: [...initial.proposals, next] } });
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summaryNextHint', 'en')));
  if (selection !== 'automatic') {
    context.app.stdin.write(ESC);
    await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', 'en')));
    context.app.stdin.write('\x10');
    await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', 'en')));
    context.app.stdin.write('\x10');
    await waitFor(() => expectReplacementProposal(context.app.lastFrame()!));
  }
  if (selection === 'closed') {
    context.app.stdin.write(ESC);
    await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', 'en')));
  }
  if (selection === 'removed') {
    context.client.change({ state: { ...initial, revision: 5 } });
    await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.summaryNextHint', 'en')));
  }

  await typeAndSubmit(context, '/verify');

  await waitFor(() => expect(context.client.commands()).toEqual([{
    kind: 'message', text: '/verify',
    ...(selection === 'selected' ? { proposalReference: { proposalId: next.proposalId, revision: next.revision } } : {}),
  }]));
});

it('returns to the same Manager proposal on Escape and explicitly approves tracking issue creation', async () => {
  const context = mount('ja');
  await showProposal(context);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('このゴールの Issue を作りますか？'));
  context.app.stdin.write(UP);
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).toContain('この内容でゴールを登録しますか？'));
  expect(context.client.commands()).toEqual([]);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.app.lastFrame()).toContain('このゴールの Issue を作りますか？'));
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary', createIssue: true,
    proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]));
});

it.each(['typed', 'Tab completion', 'pasted'] as const)('regenerates a displayed proposal without approval or competing withdrawal using %s input', async (delivery) => {
  const context = mount();
  await showProposal(context, summaryA, 4);
  if (delivery === 'pasted') await typeAndSubmit(context, '  /make-goal  ');
  else {
    for (const character of delivery === 'typed' ? '/make-goal' : '/ma') {
      context.app.stdin.write(character);
    }
    if (delivery === 'Tab completion') {
      await waitFor(() => expect(context.app.lastFrame()).toMatch(/^❯ \/make-goal  /mu));
      context.app.stdin.write('\t');
    }
    await waitFor(() => expect(promptFrame(context)).toContain('/make-goal'));
    context.app.stdin.write(ENTER);
  }
  await waitFor(() => expect(context.client.commands()).toEqual([
    expect.objectContaining({ kind: 'message', requestProposal: true, goalProposalRequest: { mode: 'single' } }),
  ]));
  await showProposal(context, summaryB, 5);
  await finish(context, 'Replacement ready');
  await waitFor(() => expectReplacementProposal(context.app.lastFrame()!));
  expect(context.client.commands().map((command) => command.kind)).toEqual(['message']);
  expect((context.client.getSnapshot().state?.approvals[0] ?? null)).toBeNull();
});

it.each([
  { text: '/make-goal export only', mode: 'single', comment: 'export only' },
  { text: '/make-goals', mode: 'batch' },
  { text: '/make-goals one per issue', mode: 'batch', comment: 'one per issue' },
] as const)('submits $text as $mode without dismissing the displayed Manager proposal', async ({ text, ...goalProposalRequest }) => {
  const context = mount();
  await showProposal(context);
  for (const character of text) context.app.stdin.write(character);
  await waitFor(() => expect(promptFrame(context)).toContain(text));
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([
    expect.objectContaining({ kind: 'message', requestProposal: true, goalProposalRequest }),
  ]));
  const [command] = context.client.commands();
  expect(command?.kind === 'message' && command.requestProposalBatch)
    .toBe(goalProposalRequest.mode === 'batch' ? true : undefined);
});

it.each(['empty', 'draft', 'proposal'] as const)(
  'keeps %s input and the displayed proposal unchanged after retired key Ctrl+N', async (state) => {
    const client = new ManagerClientDouble();
    const context = mount('en', client);
    if (state === 'proposal') await showProposal(context);
    else if (state === 'draft') {
      context.app.stdin.write('unsent draft');
      await waitFor(() => expect(promptFrame(context)).toContain('unsent draft'));
    } else await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
    const before = context.app.lastFrame();
    context.app.stdin.write('\x0e');
    await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
    expect(context.client.commands()).toEqual([]);
    expect(context.app.lastFrame()).toBe(before);
  });

it.each(['empty', 'draft', 'proposal'] as const)('opens Epic browsing and restores the same %s input and proposal on Escape', async (state) => {
  const client = new ManagerClientDouble();
  const context = mount('en', client);
  if (state === 'proposal') await showProposal(context);
  else if (state === 'draft') {
    context.app.stdin.write('unsent draft');
    await waitFor(() => expect(promptFrame(context)).toContain('unsent draft'));
  } else await waitFor(() => expect(promptFrame(context)).toContain('Discuss your goal'));
  const before = context.app.lastFrame();
  const pending = (client.getSnapshot().state?.proposals[0] ?? null);
  context.app.stdin.write('\x14');
  await waitFor(() => {
    expect(context.app.lastFrame()).toContain(getLabel('manager.epics.listTitle', 'en'));
    expect(context.app.lastFrame()).toContain(getLabel('manager.epics.workspaceRequired', 'en'));
  });
  expect(client.commands()).toEqual([]);
  expect((client.getSnapshot().state?.proposals[0] ?? null)).toEqual(pending);
  context.app.stdin.write(ESC);
  await waitFor(() => expect(context.app.lastFrame()).toBe(before));
  expect(client.commands()).toEqual([]);
});

it('keeps the saved proposal when a /make-goal prefix becomes ordinary conversation input', async () => {
  const context = mount();
  await showProposal(context);
  const pending = context.client.getSnapshot().state!.proposals;
  context.app.stdin.write('/ma');
  await waitFor(() => expect(promptFrame(context)).toContain('/ma'));
  expect(context.client.commands()).toEqual([]);
  context.app.stdin.write('p');
  await waitFor(() => {
    expect(context.client.commands()).toEqual([]);
    expect(context.client.getSnapshot().state!.proposals).toEqual(pending);
    expect(promptFrame(context)).toContain('/map');
  });
});

it.each(['ja', 'en'] as const)('sends the summary instruction but displays only short processing status in %s', async (lang) => {
  const context = mount(lang);
  const { client, app } = context;
  client.submit.mockImplementation(async (_command, onAccepted) => {
    const operationId = randomUUID();
    onAccepted?.(operationId);
    client.change({ state: { ...client.getSnapshot().state!, running: { operationId, kind: 'message' } } });
    return { kind: 'accepted', operationId };
  });
  await typeAndSubmit(context, '/make-goal');
  await waitFor(() => {
    expect(client.commands()).toEqual([
      expect.objectContaining({ kind: 'message', requestProposal: true, goalProposalRequest: { mode: 'single' } }),
    ]);
    expect(app.lastFrame()).toContain(getLabel('manager.summaryWorking', lang));
    expect(app.lastFrame()).not.toContain(getLabel('manager.goSummaryRequest', lang));
  });
  await finish(context, 'Please describe the objective.');
  await waitFor(() => expect(app.lastFrame()!.replace(/\s/gu, '')).toContain(getLabel('manager.goSummaryUnavailable', lang).replace(/\s/gu, '')));
  app.stdin.write('Next message\r');
  await waitFor(() => expect(client.commands().at(-1)).toEqual({ kind: 'message', text: 'Next message' }));
});

it.each(['ja', 'en'] as const)('approves exactly the restored revision after confirming the Issue choice in %s', async (lang) => {
  const context = mount(lang);
  await showProposal(context, summaryB, 4);
  approveSummary(context);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]));
  const operationId = await context.client.operation();
  const goal = { ...goalRecord(), ...summaryB };
  context.client.change({ state: { ...context.client.getSnapshot().state!, revision: 5, proposals: [] } });
  context.client.output({ kind: 'result', operationId, result: { kind: 'goal_registered', goal } });
  await waitFor(() => {
    expect(context.app.lastFrame()).toContain(goal.id);
    expect(context.app.lastFrame()).toContain(goal.branch);
    expect(context.app.lastFrame()).not.toContain(lang === 'ja' ? '登録する' : 'Register goal');
    expect(context.app.lastFrame()).toContain(summaryB.objective);
  });
});

it.each(['ja', 'en'] as const)('returns to conversation input without registration after Down and Enter in %s', async (lang) => {
  const context = mount(lang);
  await showProposal(context, summaryB, 4);
  context.app.stdin.write(DOWN);
  context.app.stdin.write(ENTER);
  await waitFor(() => {
    expect(context.client.commands()).toEqual([{ kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]);
    expect(context.app.lastFrame()).not.toContain(lang === 'ja' ? '登録する' : 'Register goal');
    expect(promptFrame(context)).toContain(lang === 'ja' ? 'ゴールを相談してください' : 'Discuss your goal');
  });
  await finish(context, 'Continue discussing the goal');
  await typeAndSubmit(context, 'Adjust the acceptance criteria');
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
    { kind: 'message', text: 'Adjust the acceptance criteria' },
  ]));
});

it.each([ESC, '修正', '/g', '\x1b[13;2u', '\x1b[13;3u'])('keeps revision four on closing or editing with %j', async (input) => {
  const context = mount();
  await showProposal(context);
  const pending = context.client.getSnapshot().state!.proposals;
  context.app.stdin.write(input);
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', 'en')));
  expect(context.client.commands()).toEqual([]);
  expect(context.client.getSnapshot().state!.proposals).toEqual(pending);
});

it('restores the authoritative proposal when explicit withdrawal is refused', async () => {
  const context = mount();
  await showProposal(context);
  context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message: getLabel('manager.conversation.queue_full', 'en') });
  context.app.stdin.write(ENTER);
  await waitFor(() => {
    expect(context.client.commands()).toEqual([{ kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]);
    expect(context.app.lastFrame()).toContain(summaryA.objective);
    expect(context.app.lastFrame()).toContain('Register goal');
    expect(context.app.lastFrame()?.replace(/\s+/gu, '')).toContain(getLabel('manager.conversation.queue_full', 'en').replace(/\s+/gu, ''));
  });
});

it('displays a stale approval error and requires review of the refreshed revision', async () => {
  const context = mount();
  await showProposal(context);
  context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'stale_summary',
    message: getLabel('manager.conversation.stale_summary', 'en') });
  context.client.refresh.mockImplementation(async () => { context.client.proposal(summaryB, 5); });
  approveSummary(context);
  await waitFor(() => expect(context.app.lastFrame()).toContain(summaryB.objective));
  expect(context.client.commands()).toEqual([{ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]);
  expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.stale_summary', 'en'));
  approveSummary(context);
  await waitFor(() => expect(context.client.commands()).toEqual([
    { kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }, { kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 5, conversationId: managerConversationId },
  ]));
});

it.each(['ja', 'en'] as const)('keeps original array boundaries and multiline bullet indentation in %s', async (lang) => {
  for (const field of ['outOfScope', 'acceptanceCriteria', 'constraints'] as const) {
    const context = mount(lang);
    const summary = { ...summaryA, [field]: ['CSV\n通知\n配信', 'CSV; 通知', 'CSV","通知', 'CSV', 'CSV'] };
    await showProposal(context, summary);
    const lines = context.app.lastFrame()!.split('\n').map((line) => line.replace(/^│/u, '').replace(/[│\s]+$/gu, ''));
    const index = lines.findIndex((line) => /^\s*- CSV$/u.test(line));
    expect(index).toBeGreaterThanOrEqual(0);
    const indentation = lines[index]!.match(/^\s*/u)![0].length;
    expect(lines.slice(index, index + 3).map((line) => line.slice(indentation))).toEqual(['- CSV', '  通知', '  配信']);
    expect(lines.filter((line) => line.trim() === '- CSV').length).toBeGreaterThanOrEqual(3);
    expect((context.client.getSnapshot().state?.proposals[0] ?? null)?.summary[field]).toEqual(summary[field]);
    approveSummary(context);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]));
    context.app.unmount();
  }
});

it.each(['ja', 'en'] as const)('sanitizes each bullet independently without changing the authoritative summary in %s', async (lang) => {
  const context = mount(lang);
  const summary = { ...summaryA, outOfScope: ['CSV\x1b[', '通知'], acceptanceCriteria: ['\x1b[31mCSVを取得できる\x1b[0m'] };
  await showProposal(context, summary);
  const frame = context.app.lastFrame()!;
  expect(frame).toContain('- CSV');
  expect(frame).toContain('- 通知');
  expect(frame).toContain('- CSVを取得できる');
  expect(frame).not.toContain('\x1b');
  expect((context.client.getSnapshot().state?.proposals[0] ?? null)?.summary).toEqual(summary);
});

it.each([7, 9])('keeps every element of a proposal containing %i large constraints at the display boundary', async (count) => {
  const context = mount();
  const constraints = Array.from({ length: count }, (_, index) => 'constraint-' + index + '-' + 'x'.repeat(128 * 1024));
  const summary = { ...summaryA, constraints };
  await showProposal(context, summary);
  const text = context.app.lastFrame()!.replace(/[│\s]/gu, '');
  for (const value of constraints) expect(text).toContain(toDisplayText(value));
  expect((context.client.getSnapshot().state?.proposals[0] ?? null)?.summary.constraints).toEqual(constraints);
});

it('keeps revision five on the same mounted screen after delayed revision four data and end', async () => {
  const context = mount();
  const { client } = context;
  const initial = { ...client.getSnapshot().state!, proposals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 4, repositoryDirectory: cwd, summary: summaryA }] };
  const receiver = new ConversationTransferReceiver(initial.conversationId, {
    state: (state) => client.change({ state }), item() {}, remove() {}, output: (output) => client.output(output),
    read: (readStatus) => client.change({ readStatus }),
  });
  const metadata = (revision: number, stateSequence: number) => ({ conversationId: initial.conversationId,
    transferId: randomUUID(), mode: 'initial' as const, revision, stateSequence, operationId: null });
  const collect = async (read: ReturnType<typeof metadata>, state: ConversationState, snapshot = false) => {
    const frames = [];
    for await (const { frame } of conversationTransferFrames(initial.conversationId, snapshot ? read : { ...read, mode: undefined }, snapshot ? 'snapshot' : 'output',
      (async function* () { yield snapshot ? { kind: 'state', state } : { kind: 'pending', state }; })())) frames.push(frame);
    return frames;
  };
  const old = metadata(4, 1); receiver.expectRead(old);
  const oldFrames = await collect(old, initial, true);
  oldFrames.slice(0, -1).forEach((frame) => receiver.receive(frame));
  await waitFor(() => expect(context.app.lastFrame()).toContain(summaryA.objective));
  const next = { ...initial, revision: 5, proposals: [{ ...initial.proposals[0]!, revision: 5, summary: summaryB }] };
  for (const frame of await collect(metadata(5, 3), next)) receiver.receive(frame);
  receiver.receive(oldFrames.at(-1));
  for (const frame of await collect(metadata(4, 2), initial)) receiver.receive(frame);
  await waitFor(() => expectReplacementProposal(context.app.lastFrame()!));
  approveSummary(context);
  await waitFor(() => expect(client.commands()).toEqual([{ kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 5, conversationId: managerConversationId }]));
});

it('disables approval after a mid-item disconnect and restores the whole proposal on the same screen and conversation', async () => {
  const context = mount();
  const { client } = context;
  const state = { ...client.getSnapshot().state!, proposals: [{ proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',  revision: 4, repositoryDirectory: cwd, summary: summaryA }] };
  const receiver = new ConversationTransferReceiver(state.conversationId, {
    state: (value) => client.change({ state: value }), item() {}, remove() {}, output: (output) => client.output(output),
    read: (readStatus) => client.change({ readStatus }),
  });
  const read = { conversationId: state.conversationId, transferId: randomUUID(), mode: 'initial' as const, revision: 4, stateSequence: 2, operationId: null };
  receiver.expectRead(read);
  const { conversationId, ...wire } = read;
  receiver.receive({ protocolVersion: 1, type: 'event', conversationId,
    output: { kind: 'transfer_start', purpose: 'snapshot', ...wire } });
  receiver.receive({ protocolVersion: 1, type: 'event', conversationId,
    output: { kind: 'transfer_data', transferId: read.transferId, itemIndex: 0, fragmentIndex: 0,
      finalFragment: false, data: Buffer.from('{"kind":"state",').toString('base64') } });
  receiver.disconnect();
  client.change({ connection: 'disconnected' });
  client.submit.mockResolvedValueOnce({ kind: 'error', code: 'unavailable_attachment', message: 'Disconnected' });
  await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.conversation.incomplete', 'en')));
  await typeAndSubmit(context, '/make-goal');
  await waitFor(() => expect(client.submit).toHaveBeenCalledOnce());
  expect(client.commands().some((command) => command.kind === 'approve_summary')).toBe(false);
  expect((client.getSnapshot().state?.proposals[0] ?? null)).toBeNull();
  receiver.authenticated();
  const restored = { ...read, transferId: randomUUID(), stateSequence: 0 };
  receiver.expectRead(restored);
  client.change({ connection: 'connected' });
  for await (const { frame } of conversationTransferFrames(conversationId, restored, 'snapshot',
    (async function* () { yield { kind: 'state', state }; })())) receiver.receive(frame);
  await waitFor(() => expect(context.app.lastFrame()).toContain(summaryA.objective));
  expect(client.getSnapshot().state?.conversationId).toBe(conversationId);
  expect((client.getSnapshot().state?.proposals[0] ?? null)?.summary).toEqual(summaryA);
  approveSummary(context);
  await waitFor(() => expect(client.commands().filter((command) => command.kind === 'approve_summary')).toEqual([
    { kind: 'approve_summary', createIssue: false, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
  ]));
});
