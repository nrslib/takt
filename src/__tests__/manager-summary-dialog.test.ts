import { createElement } from 'react';
import { renderToString } from 'ink';
import { describe, expect, it } from 'vitest';
import { ManagerSummaryDialog, summaryDialogRows } from '../features/manager/ManagerSummaryDialog.js';
import type { Submission } from '../features/manager/conversationPort.js';
import { getLabel } from '../shared/i18n/index.js';
import { stripAnsi } from '../shared/utils/text.js';
import { cwd, summaryA, managerConversationId, mount, showProposal, waitFor, typeAndSubmit, approveSummary, promptFrame, finish, ESC, ENTER, UP, DOWN } from './helpers/manager-tui-fixtures.js';

const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, repositoryDirectory: cwd, summary: summaryA };

it.each([
  { style: 'plain', objective: 'sk-headingfixture', repository: 'ghp_repositoryfixture' },
  { style: 'with terminal styling', objective: 's\x1b[31mk-headingfixture\x1b[0m', repository: 'gh\x1b[31mp_repositoryfixture\x1b[0m' },
])('masks $style sensitive values in the proposal heading and repository basename', ({ objective, repository }) => {
  const proposal = { ...pending, repositoryDirectory: `/test/${repository}`, summary: {
    ...summaryA, objective: `Export ${objective}\nKeep the details in the transcript`,
  } };
  const frame = stripAnsi(renderToString(createElement(ManagerSummaryDialog, {
    pending: proposal, choice: 'dismiss', issueChoice: null, lang: 'en',
  }), { columns: 120 }));
  expect(frame).toContain('Export [REDACTED]');
  expect(frame).toContain('Repository: [REDACTED]');
  expect(frame).not.toContain('sk-headingfixture');
  expect(frame).not.toContain('ghp_repositoryfixture');
});

const proposalReference = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId };
const approveCommand = { kind: 'approve_summary', createIssue: false, ...proposalReference };
const dismissCommand = { kind: 'dismiss_summary', ...proposalReference };

it.each(['typed', 'pasted', 'no draft'] as const)('clears an Issue creation choice when another client verifies the same proposal (%s)', async (input) => {
  const context = mount('en');
  await showProposal(context);
  context.app.stdin.write(UP);
  context.app.stdin.write(ENTER);
  const issueQuestion = getLabel('manager.summary.issueQuestion', 'en');
  await waitFor(() => expect(context.app.lastFrame()).toContain(issueQuestion));
  context.app.stdin.write(UP);
  const state = context.client.getSnapshot().state!;
  context.client.change({ state: { ...state, running: { kind: 'verify_summary_quint', operationId: 'quint-turn', generation: 1,
    verification: { proposalId: proposalReference.proposalId, revision: proposalReference.revision } } } });
  await waitFor(() => expect(context.app.lastFrame()).not.toContain(issueQuestion));

  if (input === 'no draft') {
    context.client.change({ state });
    await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', 'en')));
    expect(context.app.lastFrame()).not.toContain(issueQuestion);
    expect(context.client.commands()).toEqual([]);
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.app.lastFrame()).toContain(issueQuestion));
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([approveCommand]));
    return;
  }

  const text = 'Discuss the verification result';
  context.app.stdin.write(input === 'pasted' ? `\x1b[200~${text}\x1b[201~` : text);
  await waitFor(() => expect(promptFrame(context)).toContain(text));
  context.client.change({ state });
  context.app.stdin.write(ENTER);
  await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text }]));
});

describe.each(['ja', 'en'] as const)('goal proposal confirmation in %s', (lang) => {
  it.each(['dismiss', 'approve', 'quint', 'discuss'] as const)('shows the registration choices with %s selected', (choice) => {
    const text = stripAnsi(renderToString(createElement(ManagerSummaryDialog, { pending, choice, issueChoice: null, lang }), { columns: 120 }));
    const rows = text.split('\n').slice(1, -1).map((row) => row.replace(/^│\s*|\s*│$/gu, ''));
    expect(rows.slice(0, 3)).toEqual([summaryA.objective, `${getLabel('manager.summary.repository', lang)}: manager-repository`,
      getLabel('manager.summary.detailsInTranscript', lang)]);
    expect(rows.slice(3)).toEqual(lang === 'ja' ? [
      'この内容でゴールを登録しますか？', 'このゴールについて話す', 'Quint で検証', '登録する', '登録せずに会話に戻る',
      '「登録せずに会話に戻る」を選ぶか修正内容を直接入力すると、登録案を取り下げます。',
    ] : [
      'Register this goal?', 'Discuss this goal', 'Verify with Quint', 'Register goal', 'Return to conversation without registering',
      'Choosing “Return to conversation without registering” or typing changes dismisses the proposal.',
    ]);
  });

  it('keeps the first line, repository and registration controls visible in a narrow proposal', () => {
    const summary = { ...summaryA, objective: `${'CSVの出力を改善する'.repeat(12)}\n後続の詳しい説明` };
    const text = stripAnsi(renderToString(createElement(ManagerSummaryDialog, { pending: { ...pending, summary }, choice: 'dismiss', issueChoice: null, lang }), { columns: 38 }));
    const [, heading, repository] = text.split('\n');
    expect(heading).toContain('CSVの出力を改善する');
    expect(heading).toContain('…');
    expect(repository).toContain('manager-repository');
    expect(text).not.toContain('後続の詳しい説明');
    expect(text).toContain(getLabel('manager.summary.approve', lang));
    expect(text.split('\n')).toHaveLength(summaryDialogRows(38, lang));
  });

  it('submits Quint verification for the displayed revision without approving it', async () => {
    const context = mount(lang);
    await showProposal(context);
    context.app.stdin.write(UP);
    context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'verify_summary_quint', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
    ]));
  });

  it('interrupts a Quint verification started from another client during Issue confirmation', async () => {
    const context = mount(lang);
    await showProposal(context);
    context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    const issueQuestion = getLabel('manager.summary.issueQuestion', lang);
    await waitFor(() => expect(context.app.lastFrame()).toContain(issueQuestion));
    const state = context.client.getSnapshot().state!;
    const operationId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    context.client.change({ state: { ...state, running: { kind: 'verify_summary_quint', operationId, generation: 1,
      verification: { proposalId: proposalReference.proposalId, revision: proposalReference.revision } } } });
    await waitFor(() => expect(context.app.lastFrame()).not.toContain(issueQuestion));
    context.app.stdin.write(ESC);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'abort_turn', operationId, generation: 1 }]));
  });

  it.each(['verify_summary_quint', 'approve_summary', 'message'] as const)(
    'keeps the proposal after an attached discussion and handles %s on the same screen', async (next) => {
      const context = mount(lang);
      await showProposal(context);
      for (let index = 0; index < 3; index++) context.app.stdin.write(UP);
      context.app.stdin.write(ENTER);
      await waitFor(() => expect(context.app.lastFrame()).toContain('aaaaaaaa v4'));
      expect(context.client.commands()).toEqual([]);
      await typeAndSubmit(context, '/skill:bad:anything');
      await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('tui.skills.tool', lang, { tools: 'claude, codex, opencode' })));
      expect(context.app.lastFrame()).toContain('aaaaaaaa v4');
      expect(context.client.commands()).toEqual([]);
      context.app.stdin.write('Discuss constraints');
      await waitFor(() => expect(promptFrame(context)).toContain('Discuss constraints'));
      context.app.stdin.write(ENTER);
      const firstCommand = { kind: 'message', text: 'Discuss constraints',
        proposalReference: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4 } };
      await waitFor(() => expect(context.client.commands()).toEqual([firstCommand]));
      const operationId = await context.client.operation();
      const state = context.client.getSnapshot().state!;
      context.client.change({ state: { ...state, running: { operationId, generation: 1, kind: 'turn' } } });
      await finish(context, 'Discussion received');
      await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', lang)));
      expect(context.app.lastFrame()).not.toContain('aaaaaaaa v4');

      const proposal = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId };
      if (next === 'message') {
        await typeAndSubmit(context, 'Next message');
        await waitFor(() => expect(context.client.commands()).toEqual([
          firstCommand, { kind: 'dismiss_summary', ...proposal }, { kind: 'message', text: 'Next message' },
        ]));
      } else {
        if (next === 'approve_summary') approveSummary(context);
        else {
          context.app.stdin.write(UP);
          context.app.stdin.write(UP);
          context.app.stdin.write(ENTER);
        }
        await waitFor(() => expect(context.client.commands()).toEqual([
          firstCommand, next === 'approve_summary' ? approveCommand : { kind: next, ...proposal },
        ]));
      }
    },
  );

  it('detaches before interrupting an unrelated turn and restores the proposal actions', async () => {
    const context = mount(lang);
    await showProposal(context);
    for (let index = 0; index < 3; index++) context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.app.lastFrame()).toContain('aaaaaaaa v4'));
    const state = context.client.getSnapshot().state!;
    context.client.change({ state: { ...state, running: { operationId: 'unrelated', generation: 1, kind: 'turn' } } });

    context.app.stdin.write(ESC);
    await waitFor(() => expect(context.app.lastFrame()).not.toContain('aaaaaaaa v4'));
    expect(context.client.commands()).toEqual([]);
    context.client.change({ state });
    await waitFor(() => expect(context.app.lastFrame()).toContain(getLabel('manager.verifyProposalQuintAction', lang)));
    context.app.stdin.write(UP);
    context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'verify_summary_quint', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
    ]));
  });

  it('does not dismiss the revised proposal while composing a message attached to the prior revision', async () => {
    const context = mount(lang);
    await showProposal(context);
    for (let index = 0; index < 3; index++) context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.app.lastFrame()).toContain('aaaaaaaa v4'));
    const current = context.client.getSnapshot().state!;
    context.client.change({ state: { ...current, revision: 5, proposals: current.proposals.map((proposal) => ({ ...proposal, revision: 5 })) } });

    context.app.stdin.write('Discuss the displayed revision');
    await waitFor(() => expect(promptFrame(context)).toContain('Discuss the displayed revision'));
    context.app.stdin.write(ENTER);

    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'message', text: 'Discuss the displayed revision',
      proposalReference: { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4 } }]));
    expect(context.client.getSnapshot().state?.proposals[0]?.revision).toBe(5);
  });

  it.each(['running', 'queued', 'sending'] as const)('switches Escape guidance between idle and %s processing', async (phase) => {
    const context = mount(lang);
    await showProposal(context);
    const compact = (text: string): string => text.replace(/\s/gu, '');
    const idle = compact(getLabel('manager.summaryInputHint', lang));
    const working = compact(getLabel('manager.summaryInputHintWorking', lang));
    await waitFor(() => expect(compact(context.app.lastFrame()!)).toContain(idle));
    const state = context.client.getSnapshot().state!;
    let finishSending: (() => void) | undefined;
    if (phase === 'sending') {
      context.client.submit.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { finishSending = resolve; });
        return { kind: 'accepted', operationId: 'summary' };
      });
      await typeAndSubmit(context, '/make-goal');
    } else {
      context.client.change({ state: { ...state, ...(phase === 'running'
        ? { running: { operationId: 'turn', generation: 1, kind: 'message' as const } }
        : { queuedMessageCount: 1 }) } });
    }
    try {
      await waitFor(() => {
        expect(compact(context.app.lastFrame()!)).toContain(working);
        expect(compact(context.app.lastFrame()!)).not.toContain(idle);
      });
    } finally {
      finishSending?.();
      context.client.change({ state });
    }
    await waitFor(() => expect(compact(context.app.lastFrame()!)).toContain(idle));
  });

  it.each(['approve_summary', 'dismiss_summary'] as const)('hides the confirmation while %s awaits its response', async (kind) => {
    const context = mount(lang);
    await showProposal(context);
    let respond!: (response: Submission) => void;
    let firstSubmittedFrame!: number;
    context.client.submit.mockImplementationOnce(() => {
      firstSubmittedFrame = context.app.frames.length;
      return new Promise((resolve) => { respond = resolve; });
    });
    if (kind === 'approve_summary') approveSummary(context);
    else context.app.stdin.write(ENTER);
    try {
      await waitFor(() => {
        expect(context.client.commands()).toEqual([kind === 'approve_summary' ? approveCommand : dismissCommand]);
        expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', lang));
        expect(context.app.lastFrame()).toContain(lang === 'ja' ? '処理中' : 'Working');
      });
      for (const frame of context.app.frames.slice(firstSubmittedFrame)) {
        expect(frame).not.toContain(getLabel('manager.summary.confirmation', lang));
      }
      context.app.stdin.write(DOWN);
      context.app.stdin.write(ENTER);
      expect(context.client.commands()).toHaveLength(1);
    } finally {
      respond({ kind: 'accepted', operationId: kind });
    }
    await context.client.operation();
    const state = context.client.getSnapshot().state!;
    context.client.change({ state: { ...state,
      proposals: structuredClone(state.proposals),
      running: { operationId: kind, kind } } });
    context.client.output({ kind: 'progress', operationId: kind, message: 'Operation pending' });
    await waitFor(() => {
      expect(context.app.lastFrame()).toContain('Operation pending');
      expect(context.app.lastFrame()).toContain(lang === 'ja' ? '処理中' : 'Working');
      expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', lang));
    });
  });

  it('restores the confirmation with the default choice after a pending registration response fails', async () => {
    const context = mount(lang);
    await showProposal(context);
    let respond!: (response: Submission) => void;
    context.client.submit.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
    approveSummary(context);
    try {
      await waitFor(() => {
        expect(context.client.commands()).toEqual([approveCommand]);
        expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', lang));
      });
    } finally {
      respond({ kind: 'error', code: 'queue_full', message: 'Registration rejected' });
    }
    await waitFor(() => {
      expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', lang));
      expect(context.app.lastFrame()).toContain('Registration rejected');
    });
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([approveCommand, dismissCommand]));
  });

  it.each(['rejected', 'disconnected', 'result'] as const)('restores the confirmation with the default choice after registration fails via %s', async (failure) => {
    const context = mount(lang);
    await showProposal(context);
    if (failure === 'rejected') {
      context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message: 'Registration rejected' });
    } else if (failure === 'disconnected') {
      context.client.submit.mockRejectedValueOnce(new Error('Registration disconnected'));
    }
    approveSummary(context);
    await waitFor(() => expect(context.client.commands()).toEqual([approveCommand]));
    if (failure === 'result') {
      const operationId = await context.client.operation();
      await waitFor(() => expect(context.app.lastFrame()).not.toContain(getLabel('manager.summary.confirmation', lang)));
      context.client.output({ kind: 'result', operationId,
        result: { kind: 'error', code: 'registration_failed', message: 'Registration failed' } });
    }
    await waitFor(() => {
      expect(context.app.lastFrame()).toContain(getLabel('manager.summary.confirmation', lang));
      expect(context.app.lastFrame()).toContain('Registration');
    });
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([approveCommand, dismissCommand]));
  });

  it.each([ENTER, DOWN + ENTER, ESC])('dismisses the proposal without registration on %j', async (input) => {
    const context = mount(lang);
    await showProposal(context);
    if (input === DOWN + ENTER) context.app.stdin.write(DOWN);
    context.app.stdin.write(input === DOWN + ENTER ? ENTER : input);
    await waitFor(() => expect(context.client.commands()).toEqual([dismissCommand]));
  });
});
