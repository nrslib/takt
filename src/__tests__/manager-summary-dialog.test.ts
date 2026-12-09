import { createElement } from 'react';
import { renderToString } from 'ink';
import { describe, expect, it } from 'vitest';
import { ManagerSummaryDialog, summaryDialogRows } from '../features/manager/ManagerSummaryDialog.js';
import type { Submission } from '../features/manager/conversationPort.js';
import { getLabel } from '../shared/i18n/index.js';
import { stripAnsi } from '../shared/utils/text.js';
import { cwd, managerConversationId, mount, showProposal, summaryA, waitFor, typeAndSubmit, ESC, ENTER, UP, DOWN } from './helpers/manager-tui-fixtures.js';

const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, repositoryDirectory: cwd, summary: summaryA };

it.each([
  { style: 'plain', objective: 'sk-headingfixture', repository: 'ghp_repositoryfixture' },
  { style: 'with terminal styling', objective: 's\x1b[31mk-headingfixture\x1b[0m', repository: 'gh\x1b[31mp_repositoryfixture\x1b[0m' },
])('masks $style sensitive values in the proposal heading and repository basename', ({ objective, repository }) => {
  const proposal = { ...pending, repositoryDirectory: `/test/${repository}`, summary: {
    ...summaryA, objective: `Export ${objective}\nKeep the details in the transcript`,
  } };
  const frame = stripAnsi(renderToString(createElement(ManagerSummaryDialog, {
    pending: proposal, approve: false, lang: 'en',
  }), { columns: 120 }));
  expect(frame).toContain('Export [REDACTED]');
  expect(frame).toContain('Repository: [REDACTED]');
  expect(frame).not.toContain('sk-headingfixture');
  expect(frame).not.toContain('ghp_repositoryfixture');
});

describe.each(['ja', 'en'] as const)('goal proposal confirmation in %s', (lang) => {
  it.each([false, true])('shows the question, registration choices and dismissal explanation with approve=%s', (approve) => {
    const text = stripAnsi(renderToString(createElement(ManagerSummaryDialog, { pending, approve, lang }), { columns: 120 }));
    const rows = text.split('\n').slice(1, -1).map((row) => row.replace(/^│\s*|\s*│$/gu, ''));
    expect(rows.slice(0, 3)).toEqual([summaryA.objective, `${getLabel('manager.summary.repository', lang)}: manager-repository`,
      getLabel('manager.summary.detailsInTranscript', lang)]);
    expect(rows.slice(3)).toEqual(lang === 'ja' ? [
      'この内容でゴールを登録しますか？', '登録する', '登録せずに会話に戻る',
      '会話に戻るか、修正内容を入力すると、この登録案は取り下げられます。',
    ] : [
      'Register this goal?', 'Register goal', 'Return to conversation without registering',
      'Returning to the conversation or typing changes dismisses this proposal.',
    ]);
  });

  it('keeps the first line, repository and registration controls visible in a narrow proposal', () => {
    const summary = { ...summaryA, objective: `${'CSVの出力を改善する'.repeat(12)}\n後続の詳しい説明` };
    const text = stripAnsi(renderToString(createElement(ManagerSummaryDialog, { pending: { ...pending, summary }, approve: false, lang }), { columns: 38 }));
    const [, heading, repository] = text.split('\n');
    expect(heading).toContain('CSVの出力を改善する');
    expect(heading).toContain('…');
    expect(repository).toContain('manager-repository');
    expect(text).not.toContain('後続の詳しい説明');
    expect(text).toContain(getLabel('manager.summary.approve', lang));
    expect(text.split('\n')).toHaveLength(summaryDialogRows(38, lang));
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
    if (kind === 'approve_summary') context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    try {
      await waitFor(() => {
        expect(context.client.commands()).toEqual([{ kind, proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]);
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
    context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    try {
      await waitFor(() => {
        expect(context.client.commands()).toEqual([{ kind: 'approve_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]);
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
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'approve_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }, { kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
    ]));
  });

  it.each(['rejected', 'disconnected', 'result'] as const)('restores the confirmation with the default choice after registration fails via %s', async (failure) => {
    const context = mount(lang);
    await showProposal(context);
    if (failure === 'rejected') {
      context.client.submit.mockResolvedValueOnce({ kind: 'error', code: 'queue_full', message: 'Registration rejected' });
    } else if (failure === 'disconnected') {
      context.client.submit.mockRejectedValueOnce(new Error('Registration disconnected'));
    }
    context.app.stdin.write(UP);
    context.app.stdin.write(ENTER);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'approve_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]));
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
    await waitFor(() => expect(context.client.commands()).toEqual([
      { kind: 'approve_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }, { kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId },
    ]));
  });

  it.each([ENTER, DOWN + ENTER, ESC])('dismisses the proposal without registration on %j', async (input) => {
    const context = mount(lang);
    await showProposal(context);
    if (input === DOWN + ENTER) context.app.stdin.write(DOWN);
    context.app.stdin.write(input === DOWN + ENTER ? ENTER : input);
    await waitFor(() => expect(context.client.commands()).toEqual([{ kind: 'dismiss_summary', proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4, conversationId: managerConversationId }]));
  });
});
