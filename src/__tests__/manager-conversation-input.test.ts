import { expect, it, vi } from 'vitest';
import type { Key } from 'ink';
import { useManagerInput } from '../features/manager/useManagerInput.js';
import { createEditorState } from '../features/tui/editorState.js';
import { createInquiry } from '../infra/goals/inquiry.js';

const hooks = vi.hoisted(() => ({ input: vi.fn(), paste: vi.fn() }));
vi.mock('ink', () => ({ useInput: hooks.input, usePaste: hooks.paste }));
const key: Key = { upArrow: false, downArrow: false, leftArrow: false, rightArrow: false, pageDown: false, pageUp: false,
  home: false, end: false, return: false, escape: false, ctrl: false, shift: false, tab: false, backspace: false, delete: false, meta: false, super: false, hyper: false, capsLock: false, numLock: false };
function fixture() {
  hooks.input.mockClear(); hooks.paste.mockClear();
  const options: Parameters<typeof useManagerInput>[0] = {
    images: { paste: { routeInput: vi.fn(() => false), flushPending: vi.fn(), captureClipboard: vi.fn(), discardPendingInserts: vi.fn(), discardClearedRest: vi.fn(() => null) },
      hasPending: () => false, defer: (action) => action(), select: (text) => ({ resolve: async () => ({ text, ids: [] }), accept: vi.fn(), release: vi.fn() }), stop: async () => {},
      clearDraft: vi.fn() },
    currentHandlers: { current: null },
    exiting: { current: false }, active: { current: true }, isRegistering: () => false, savingAnswer: { current: null }, editorRef: { current: createEditorState('answer') },
    edit: vi.fn(), submit: vi.fn(), abortTurn: vi.fn(), onExit: vi.fn(), browseTools: vi.fn(), contentWidth: 80, canApprove: () => true,
    abortConfirmation: { abortTarget: null, setAbortTarget: vi.fn(), handleInput: vi.fn() },
    questionAnswer: { answerTarget: null, bodyText: '', bodyRange: undefined, discussion: null, finishDiscussion: vi.fn(() => null), clearAnswer: vi.fn(() => true), beginAnswer: vi.fn(), switchToFreeText: vi.fn(),
      handleNavigation: vi.fn(() => false), handleInput: vi.fn(() => true) },
    summaryApproval: { choice: 'dismiss', reset: vi.fn(), pending: null, setPending: vi.fn(), close: vi.fn(), handleInput: vi.fn(() => true),
      issueChoice: null, handleIssueInput: vi.fn(() => false), closeIssueChoice: vi.fn(), isChoosingIssue: vi.fn(() => false),
      isChoiceNavigated: vi.fn(() => false) },
    isSummaryVisible: () => false,
    isDeletionConfirming: vi.fn(() => false),
    handleDeletionInput: vi.fn(() => false),
    selection: { selection: null, open: vi.fn(() => true), close: vi.fn(), refresh: vi.fn(), handleInput: vi.fn(), isOpen: vi.fn(() => false) },
    selectTarget: vi.fn(), confirmGoalOperation: vi.fn(async () => {}), saveAnswer: vi.fn(async () => {}), register: vi.fn(async () => {}),
    verifyProposal: vi.fn(async () => {}),
    hasProposalAttachment: false,
    proposalMenuOpen: false,
    clearProposalDiscussion: () => false,
    onInputUnavailable: vi.fn(), openMenu: vi.fn(), showProposal: vi.fn(), slashCompletion: { active: false, completions: [], completionIndex: 0, reset: vi.fn(), handleInput: vi.fn(() => false) },
    isEpicsOpen: vi.fn(() => false), openEpics: vi.fn(), handleEpicInput: vi.fn(),
  };
  return { options, bind() {
    useManagerInput(options);
    return hooks.input.mock.calls.at(-1)![0] as (input: string, key: Key) => void;
  } };
}
it('routes Ctrl+O and history paging without changing the draft, completion selection or active turn', () => {
  const f = fixture(); const input = f.bind();
  f.options.editorRef.current = { ...createEditorState('日本語の下書き'), cursor: 3 };
  const editor = structuredClone(f.options.editorRef.current);
  input('o', { ...key, ctrl: true });
  input('', { ...key, pageDown: true });
  input('', { ...key, pageUp: true });
  expect(vi.mocked(f.options.browseTools).mock.calls).toEqual([['toggle'], ['next'], ['previous']]);
  expect(f.options.editorRef.current).toEqual(editor);
  expect(f.options.edit).not.toHaveBeenCalled();
  expect(f.options.submit).not.toHaveBeenCalled();
  expect(f.options.openEpics).not.toHaveBeenCalled();
  expect(f.options.abortTurn).not.toHaveBeenCalled();
  expect(f.options.slashCompletion.reset).not.toHaveBeenCalled();
  input('', { ...key, escape: true });
  expect(f.options.abortTurn).toHaveBeenCalledOnce();
});
it('accepts and edits an inquiry answer while a model turn is active', () => {
  const f = fixture();
  f.options.questionAnswer.answerTarget = { pending: { goalId: null, owner: { kind: 'repository', repositoryDirectory: '/repo' },
    question: createInquiry({ body: 'Width?' }) }, stage: 'question', choice: null, answer: {}, bodyOffset: 0 };
  const input = f.bind();
  input('', { ...key, return: true });
  expect(f.options.questionAnswer.handleInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ return: true }), true,
    f.options.editorRef, f.options.saveAnswer);
  const paste = hooks.paste.mock.calls.at(-1)![0] as (text: string) => void;
  paste('80');
  expect(f.options.questionAnswer.switchToFreeText).toHaveBeenCalledOnce();
  expect(f.options.edit).toHaveBeenCalled();
});
it('confirms a goal abort during a model turn and routes Escape only to turn interruption', () => {
  const f = fixture();
  f.options.abortConfirmation.abortTarget = { goal: { id: 'goal', objective: 'Goal', status: 'created', executionStatus: 'active', repositoryDirectory: '/repo' }, retry: false, kind: 'abort' };
  const input = f.bind();
  input('', { ...key, return: true });
  expect(f.options.abortConfirmation.handleInput).toHaveBeenCalledExactlyOnceWith(f.options.abortConfirmation.abortTarget,
    expect.objectContaining({ return: true }), f.options.confirmGoalOperation);
  input('', { ...key, escape: true });
  expect(f.options.abortTurn).toHaveBeenCalledOnce();
});
it.each(['abort', 'delete'] as const)('reports which %s confirmation blocks typed and pasted text', (kind) => {
  const f = fixture();
  f.options.abortConfirmation.abortTarget = { goal: { id: 'goal', objective: 'Goal', status: 'completed', executionStatus: 'active', repositoryDirectory: '/repo' }, retry: false, kind };
  const input = f.bind();
  input('x', key);
  const paste = hooks.paste.mock.calls.at(-1)![0] as (text: string) => void;
  paste('pasted');
  expect(vi.mocked(f.options.onInputUnavailable).mock.calls).toEqual([[kind], [kind]]);
  expect(f.options.edit).not.toHaveBeenCalled();
});
it('submits a new human message and opens read menus during a model turn', () => {
  const f = fixture(); const input = f.bind();
  input('', { ...key, return: true });
  expect(f.options.submit).toHaveBeenCalledExactlyOnceWith('answer');
  input('r', { ...key, ctrl: true }); input('g', { ...key, ctrl: true });
  expect(vi.mocked(f.options.openMenu).mock.calls).toEqual([['answer'], ['goal']]);
});

it('replays deferred keys against the latest screen state', () => {
  const f = fixture();
  const deferred: (() => void)[] = [];
  let pending = true;
  f.options.images.hasPending = () => pending;
  f.options.images.defer = (action) => { deferred.push(action); };
  f.options.openEpics = vi.fn(() => vi.mocked(f.options.isEpicsOpen).mockReturnValue(true));
  const input = f.bind();
  input('t', { ...key, ctrl: true });
  input('', { ...key, return: true });
  pending = false;
  deferred.shift()!();
  expect(f.options.openEpics).toHaveBeenCalledOnce();
  deferred.shift()!();
  expect(f.options.handleEpicInput).toHaveBeenCalledOnce();
  expect(f.options.submit).not.toHaveBeenCalled();
});


it('submits /verify from the TUI without dismissing the pending proposal while typing', () => {
  const f = fixture();
  f.options.editorRef.current = createEditorState('/verif');
  f.options.summaryApproval.pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, repositoryDirectory: '/repo', summary: {
    objective: 'Export', outOfScope: [], acceptanceCriteria: ['Check specifications'], constraints: [],
    specifications: { gherkin: 'Feature: Export' },
  } };
  const input = f.bind();
  input('y', key);
  expect(f.options.summaryApproval.close).not.toHaveBeenCalled();
  f.options.editorRef.current = createEditorState('/verify');
  input('', { ...key, return: true });
  expect(f.options.submit).toHaveBeenCalledExactlyOnceWith('/verify');
});

it('routes proposal navigation ahead of slash completion while the proposal menu is open', () => {
  const f = fixture();
  const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1, repositoryDirectory: '/repo', summary: {
    objective: 'Export', outOfScope: [], acceptanceCriteria: ['Check specifications'], constraints: [],
    specifications: { gherkin: 'Feature: Export' },
  } };
  f.options.summaryApproval.pending = pending;
  f.options.editorRef.current = createEditorState('/ver');
  f.options.proposalMenuOpen = true;
  f.options.slashCompletion.active = true;
  const input = f.bind();
  input('', { ...key, downArrow: true });
  expect(f.options.slashCompletion.handleInput).not.toHaveBeenCalled();
  expect(f.options.summaryApproval.handleInput).toHaveBeenCalledExactlyOnceWith(pending,
    expect.objectContaining({ downArrow: true }), f.options.verifyProposal);
});

it('routes Tab to slash completion while the proposal menu is open', () => {
  const f = fixture();
  f.options.summaryApproval.pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1,
    repositoryDirectory: '/repo', summary: { objective: 'Export', outOfScope: [],
      acceptanceCriteria: ['Check specifications'], constraints: [], specifications: { gherkin: 'Feature: Export' } } };
  f.options.editorRef.current = createEditorState('/ver');
  f.options.proposalMenuOpen = true;
  f.options.slashCompletion.completions = [{ command: '/verify', description: 'Verify proposal' }];
  f.options.slashCompletion.handleInput = vi.fn((pressedKey, complete) => {
    if (!pressedKey.tab) return false;
    complete('/verify ');
    return true;
  });
  const input = f.bind();
  input('', { ...key, tab: true });
  expect(f.options.slashCompletion.handleInput).toHaveBeenCalledOnce();
  expect(f.options.summaryApproval.handleInput).not.toHaveBeenCalled();
  expect(f.options.submit).not.toHaveBeenCalled();
  expect(f.options.edit).toHaveBeenCalledOnce();
  expect(f.options.summaryApproval.close).not.toHaveBeenCalled();
});

it('runs an explicitly selected proposal action with a command draft', () => {
  const f = fixture();
  const pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1,
    repositoryDirectory: '/repo', summary: { objective: 'Export', outOfScope: [],
      acceptanceCriteria: ['Check specifications'], constraints: [], specifications: { gherkin: 'Feature: Export' } } };
  f.options.summaryApproval.pending = pending;
  f.options.editorRef.current = createEditorState('/verify');
  f.options.proposalMenuOpen = true;
  f.options.summaryApproval.isChoiceNavigated = vi.fn(() => true);
  const input = f.bind();
  input('', { ...key, upArrow: true });
  input('', { ...key, return: true });
  expect(f.options.summaryApproval.handleInput).toHaveBeenCalledTimes(2);
  expect(f.options.submit).not.toHaveBeenCalled();
});

it('submits command text from an open proposal menu without treating Enter as dismissal', () => {
  const f = fixture();
  f.options.summaryApproval.pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 1,
    repositoryDirectory: '/repo', summary: { objective: 'Export', outOfScope: [],
      acceptanceCriteria: ['Check specifications'], constraints: [], specifications: { gherkin: 'Feature: Export' } } };
  f.options.editorRef.current = createEditorState('/verify');
  f.options.proposalMenuOpen = true;
  const input = f.bind();
  input('', { ...key, return: true });
  expect(f.options.summaryApproval.handleInput).not.toHaveBeenCalled();
  expect(f.options.submit).toHaveBeenCalledExactlyOnceWith('/verify');
});

it('routes Ctrl+T to Epics before turn interruption and blocks pasted conversation input while browsing', () => {
  const f = fixture();
  vi.mocked(f.options.isEpicsOpen).mockReturnValue(true);
  const input = f.bind();
  input('', { ...key, escape: true });
  expect(f.options.handleEpicInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ escape: true }));
  expect(f.options.abortTurn).not.toHaveBeenCalled();
  const paste = hooks.paste.mock.calls.at(-1)![0] as (text: string) => void;
  paste('Do not modify the draft');
  expect(f.options.edit).not.toHaveBeenCalled();
  input('t', { ...key, ctrl: true });
  expect(f.options.openEpics).toHaveBeenCalledOnce();
  expect(f.options.browseTools).not.toHaveBeenCalled();
  expect(f.options.submit).not.toHaveBeenCalled();
});

it('exits immediately on Ctrl+C with an empty manager draft even while image work is pending', () => {
  const f = fixture();
  f.options.editorRef.current = createEditorState('');
  f.options.images.hasPending = () => true;
  const defer = vi.fn();
  f.options.images.defer = defer;
  const input = f.bind();
  input('c', { ...key, ctrl: true });
  expect(f.options.onExit).toHaveBeenCalledOnce();
  expect(defer).not.toHaveBeenCalled();
  expect(f.options.edit).not.toHaveBeenCalled();
});

it('leaves a non-editable manager screen on Ctrl+C even when the hidden draft has text', () => {
  const f = fixture();
  vi.mocked(f.options.isEpicsOpen).mockReturnValue(true);
  const input = f.bind();
  input('c', { ...key, ctrl: true });
  expect(f.options.onExit).toHaveBeenCalledOnce();
  expect(f.options.edit).not.toHaveBeenCalled();
  expect(f.options.submit).not.toHaveBeenCalled();
});

it('leaves the manager screen on Ctrl+C while an answer is being saved', () => {
  const f = fixture();
  f.options.savingAnswer.current = { operationId: null };
  const input = f.bind();
  input('c', { ...key, ctrl: true });
  expect(f.options.onExit).toHaveBeenCalledOnce();
  expect(f.options.edit).not.toHaveBeenCalled();
  expect(f.options.submit).not.toHaveBeenCalled();
});

it.each([false, true])('closes the manager screen on Ctrl+C during Issue confirmation with a hidden draft (createIssue=%s)', (createIssue) => {
  const f = fixture();
  f.options.editorRef.current = createEditorState('hidden draft');
  f.options.isSummaryVisible = () => true;
  f.options.proposalMenuOpen = true;
  f.options.summaryApproval.pending = { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', revision: 4,
    repositoryDirectory: '/repo', summary: { objective: 'Export', outOfScope: [], acceptanceCriteria: ['Check specifications'],
      constraints: [], specifications: { gherkin: 'Feature: Export' } } };
  f.options.summaryApproval.isChoosingIssue = () => true;
  f.options.summaryApproval.issueChoice = createIssue;
  const input = f.bind();
  input('c', { ...key, ctrl: true });
  expect(f.options.onExit).toHaveBeenCalledOnce();
  expect(f.options.edit).not.toHaveBeenCalled();
  expect(f.options.summaryApproval.reset).not.toHaveBeenCalled();
  expect(f.options.images.clearDraft).not.toHaveBeenCalled();
  expect(f.options.submit).not.toHaveBeenCalled();
});

it.each(['hidden draft', ''])('closes the manager screen on Ctrl+C during batch deletion confirmation with draft %j', (draft) => {
  const f = fixture();
  f.options.editorRef.current = createEditorState(draft);
  f.options.isDeletionConfirming = vi.fn(() => true);
  const input = f.bind();
  input('c', { ...key, ctrl: true });
  expect(f.options.onExit).toHaveBeenCalledOnce();
  expect(f.options.edit).not.toHaveBeenCalled();
  expect(f.options.images.clearDraft).not.toHaveBeenCalled();
  expect(f.options.summaryApproval.reset).not.toHaveBeenCalled();
  expect(f.options.submit).not.toHaveBeenCalled();
});

it('keeps the hidden manager draft unchanged when pasting during a batch deletion confirmation', () => {
  const f = fixture();
  f.options.isDeletionConfirming = vi.fn(() => true);
  f.bind();
  const paste = hooks.paste.mock.calls.at(-1)![0] as (text: string) => void;
  paste('pasted during confirmation');
  expect(f.options.edit).not.toHaveBeenCalled();
  expect(f.options.onInputUnavailable).not.toHaveBeenCalled();
});

it('clears the manager draft on Ctrl+C after batch deletion confirmation is closed', () => {
  const f = fixture();
  f.options.editorRef.current = createEditorState('hidden draft');
  const input = f.bind();
  input('c', { ...key, ctrl: true });
  expect(f.options.onExit).not.toHaveBeenCalled();
  expect(f.options.edit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '' }));
  expect(f.options.images.clearDraft).toHaveBeenCalledExactlyOnceWith('hidden draft');
  expect(f.options.submit).not.toHaveBeenCalled();
});

it('clears only the visible draft on Ctrl+C when an Issue choice is set outside the confirmation', () => {
  const f = fixture();
  f.options.editorRef.current = createEditorState('visible draft');
  f.options.isSummaryVisible = () => false;
  f.options.proposalMenuOpen = true;
  f.options.summaryApproval.isChoosingIssue = () => true;
  f.options.summaryApproval.issueChoice = false;
  const input = f.bind();
  input('c', { ...key, ctrl: true });
  expect(f.options.onExit).not.toHaveBeenCalled();
  expect(f.options.edit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '' }));
  expect(f.options.summaryApproval.reset).toHaveBeenCalledOnce();
  expect(f.options.images.clearDraft).toHaveBeenCalledExactlyOnceWith('visible draft');
  expect(f.options.submit).not.toHaveBeenCalled();
});
