import { Box, Text, useInput } from 'ink';
import chalk from 'chalk';
import { cleanup, render } from 'ink-testing-library';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { ManagerSelectionDialog } from '../features/manager/ManagerSelectionDialog.js';
import { isGoalSelectionCandidate, useManagerSelection, type ManagerSelectedTarget } from '../features/manager/useManagerSelection.js';
import type { ManagerDisplayGoal } from '../features/manager/savedEvents.js';
import type { PendingQuestion } from '../features/manager/inquiryAnswer.js';
import { getLabel } from '../shared/i18n/index.js';
import { ManagerView } from '../features/manager/ManagerView.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { SnapshotDisplayItem } from '../features/manager/snapshotChanges.js';
import { DOWN, ENTER, ESC, GOAL_MENU, ManagerClientDouble, waitFor } from './helpers/manager-tui-fixtures.js';

const goals: ManagerDisplayGoal[] = [
  { id: 'active-first', objective: 'First active', status: 'created', executionStatus: 'active', repositoryDirectory: '/fixture' },
  { id: 'active-second', objective: 'Second active', status: 'awaiting_merge', executionStatus: 'active', repositoryDirectory: '/fixture' },
  { id: 'paused-first', objective: 'First paused', status: 'created', executionStatus: 'paused', repositoryDirectory: '/fixture' },
  { id: 'paused-second', objective: 'Second paused', status: 'created', executionStatus: 'paused', repositoryDirectory: '/fixture' },
  { id: 'completed', objective: 'Completed', status: 'completed', executionStatus: 'active', repositoryDirectory: '/fixture' },
  { id: 'aborted', objective: 'Aborted', status: 'created', executionStatus: 'aborted', repositoryDirectory: '/fixture' },
];
const questions: PendingQuestion[] = [1, 2].map((index) => ({
  goalId: `goal-${index}`, repositoryDirectory: '/fixture', objective: `Inquiry goal ${index}`, question: {
    id: 'shared-question-id', recipient: 'human', status: 'pending', body: `Inquiry ${index}`,
  },
}));

function mount(snapshot = { goals, questions }, lang: 'en' | 'ja' = 'en') {
  const selected = vi.fn<(target: ManagerSelectedTarget) => void>();
  const opened = vi.fn<(result: boolean) => void>();
  function Probe() {
    const selection = useManagerSelection();
    useInput((input, key) => {
      if (input === 'o') opened(selection.open('answer', snapshot));
      else if (input === 'f') selection.refresh(snapshot);
      else if (input === 'g') opened(selection.open('goal', snapshot));
      else selection.handleInput(input, key, selected);
    });
    return createElement(Box, { flexDirection: 'column', width: 120 },
      createElement(Text, {}, 'Selection probe'),
      selection.selection === null ? null : createElement(ManagerSelectionDialog, { selection: selection.selection, lang }));
  }
  const app = render(createElement(Probe));
  return { app, selected, opened, refresh(next: typeof snapshot) { snapshot = next; app.stdin.write('f'); } };
}

const chalkLevel = chalk.level;
afterEach(() => { cleanup(); chalk.level = chalkLevel; });

it('selects the second inquiry with consecutive arrow and Enter input', async () => {
  const { app, selected, opened } = mount();
  app.stdin.write('o');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en')));
  expect(opened).toHaveBeenCalledWith(true);
  app.stdin.write('\x1b[A');
  app.stdin.write('\x1b[B');
  app.stdin.write('\r');
  await vi.waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'answer', target: questions[1] })));
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain(getLabel('manager.selectionHint', 'en')));
});

it('retains marked goals across list pages and refreshes without confusing identical goal IDs', async () => {
  const candidates: ManagerDisplayGoal[] = Array.from({ length: 13 }, (_, index) => ({ id: 'shared-id',
    objective: `Goal ${index}`, repositoryDirectory: `/projects/page-${index}`,
    status: index === 0 ? 'created' : 'completed', executionStatus: index === 0 ? 'paused' : 'active' }));
  const { app, selected, refresh } = mount({ goals: candidates, questions: [] });
  app.stdin.write('g');
  await waitFor(() => expect(app.lastFrame()).toContain('Goal 0'));
  app.stdin.write(' ');
  for (let index = 0; index < 11; index++) app.stdin.write(DOWN);
  await waitFor(() => {
    expect(app.lastFrame()).toContain('Goal 11');
    expect(app.lastFrame()).not.toContain('Goal 0');
  });
  app.stdin.write(' ');
  refresh({ goals: candidates.filter((_, index) => index !== 1), questions: [] });
  app.stdin.write('d');
  await waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith({ kind: 'delete_batch', targets: [candidates[0], candidates[11]] }));
});

it('retains the selected inquiry by owner and ID when an earlier candidate disappears from the same list', async () => {
  const { app, selected, refresh } = mount();
  app.stdin.write('o');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Inquiry 2'));
  app.stdin.write('\x1b[B');
  refresh({ goals, questions: [questions[1]!] });
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain('Inquiry 1'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ target: questions[1] })));
});

it.each([false, true])('returns to the latest inquiry list after withdrawal rather than restoring the old candidates (empty=%s)', async (empty) => {
  const { app, selected, refresh } = mount();
  app.stdin.write('o');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Inquiry 1'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(selected).toHaveBeenCalledOnce());
  const target = selected.mock.calls[0]![0];
  if (target.kind !== 'answer') throw new Error('Expected answer target');
  refresh({ goals, questions: empty ? [] : [questions[1]!] });
  target.onCancel();
  await vi.waitFor(() => {
    expect(app.lastFrame()).not.toContain('Inquiry 1');
    if (empty) expect(app.lastFrame()).toBe('Selection probe');
    else expect(app.lastFrame()).toContain('Inquiry 2');
  });
});

it('closes an obsolete goal action without replacing pause with resume after the same goal changes state', async () => {
  const { app, selected, refresh } = mount();
  app.stdin.write('g');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('First active'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.goalActions.pause', 'en')));
  refresh({ goals: [{ ...goals[0]!, executionStatus: 'paused' }], questions });
  await vi.waitFor(() => expect(app.lastFrame()).toBe('Selection probe'));
  app.stdin.write('\r');
  expect(selected).not.toHaveBeenCalled();
});

it.each(['ja', 'en'] as const)('renders a single row per inquiry with shared controls in %s and closes on Esc', async (lang) => {
  const { app, selected } = mount({ goals, questions }, lang);
  app.stdin.write('o');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionHint', lang)));
  expect(app.lastFrame()!.split('\n').filter((line) => line.includes('Inquiry goal'))).toHaveLength(2);
  app.stdin.write('\x1b[27u');
  await vi.waitFor(() => expect(app.lastFrame()).not.toContain('Inquiry goal'));
  expect(selected).not.toHaveBeenCalled();
});

it('does not open an empty inquiry selection', async () => {
  const { app, opened, selected } = mount({ goals: goals.slice(4), questions: [] });
  app.stdin.write('o');
  await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(false));
  expect(app.lastFrame()).not.toContain(getLabel('manager.selectionHint', 'en'));
  expect(selected).not.toHaveBeenCalled();
});

it.each([
  { moves: 0, expected: 'pause', goal: goals[0] },
  { moves: 2, expected: 'resume', goal: goals[2] },
] as const)('selects the $expected operation after choosing an ongoing goal', async ({ moves, expected, goal }) => {
  const { app, selected } = mount();
  app.stdin.write('g');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.goal', 'en')));
  expect(app.lastFrame()!.split('\n').filter((line) => / — /u.test(line)).map((line) => line.split(' — ')[0]!.replace(/[│\s]+/gu, ' ').trim()))
    .toEqual(['active-f · First active', 'active-s · Second active', 'paused-f · First paused', 'paused-s · Second paused',
      'complete · Completed', 'aborted · Aborted']);
  for (let move = 0; move < moves; move++) app.stdin.write('\x1b[B');
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.goalActions.abort', 'en')));
  expect(selected).not.toHaveBeenCalled();
  expect(app.lastFrame()).toContain(getLabel(`manager.goalActions.${expected}`, 'en'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith({ kind: expected, target: goal }));
});

it.each([
  { action: 'pause' as const, expected: ['active-first', 'active-second'] },
  { action: 'resume' as const, expected: ['paused-first', 'paused-second'] },
  { action: 'abort' as const, expected: ['active-first', 'active-second', 'paused-first', 'paused-second'] },
  { action: 'delete' as const, expected: ['completed', 'aborted'] },
])('keeps the $action eligibility rule for operation-time revalidation', ({ action, expected }) => {
  expect(goals.filter((goal) => isGoalSelectionCandidate(action, goal)).map((goal) => goal.id)).toEqual(expected);
});

it.each([
  { moves: 4, goal: goals[5]! },
  { moves: 5, goal: goals[4]! },
])('lists finished goals after ongoing ones and offers only delete for $goal.id', async ({ moves, goal }) => {
  const { app, selected } = mount({ goals: [goals[5]!, goals[0]!, goals[4]!, goals[1]!, goals[2]!, goals[3]!], questions });
  app.stdin.write('g');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.goal', 'en')));
  for (let move = 0; move < moves; move++) app.stdin.write('\x1b[B');
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.action', 'en')));
  expect(app.lastFrame()!.split('\n').slice(3, -2).map((row) => row.replace(/[│\s]+/gu, ' ').trim()))
    .toEqual([getLabel('manager.goalActions.delete', 'en')]);
  app.stdin.write('\r');
  await vi.waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith({ kind: 'delete', target: goal }));
});

it('closes a delete action when the finished goal disappears', async () => {
  const { app, selected, refresh } = mount({ goals: [goals[4]!], questions });
  app.stdin.write('g');
  await vi.waitFor(() => expect(app.lastFrame()).toContain('Completed'));
  app.stdin.write('\r');
  await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.goalActions.delete', 'en')));
  refresh({ goals: [], questions });
  await vi.waitFor(() => expect(app.lastFrame()).toBe('Selection probe'));
  app.stdin.write('\r');
  expect(selected).not.toHaveBeenCalled();
});

it.each(['answer', 'goal'] as const)('moves a ten-row %s window without changing the selected target', async (kind) => {
  const candidates = Array.from({ length: 12 }, (_, index) => `Candidate ${String(index + 1).padStart(2, '0')}`);
  const snapshot = {
    goals: candidates.map((objective, index) => ({ ...goals[0]!, id: `goal-${index}`, objective })),
    questions: candidates.map((objective, index) => ({ question: questions[0]!.question, repositoryDirectory: '/fixture', goalId: `goal-${index}`, objective })),
  };
  const { app, selected } = mount(snapshot);
  const visible = (): string[] => app.lastFrame()!.split('\n').filter((row) => row.includes('Candidate '));
  app.stdin.write(kind === 'answer' ? 'o' : 'g');
  await vi.waitFor(() => expect(visible()).toHaveLength(10));
  for (const name of candidates.slice(0, 10)) expect(visible().some((row) => row.includes(name))).toBe(true);
  for (let move = 0; move < 10; move++) app.stdin.write('\x1b[B');
  await vi.waitFor(() => {
    expect(visible()).toHaveLength(10);
    expect(visible().some((row) => row.includes(candidates[10]!))).toBe(true);
    expect(visible().some((row) => row.includes(candidates[0]!))).toBe(false);
  });
  app.stdin.write('\r');
  if (kind === 'goal') {
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.goalActions.pause', 'en')));
    app.stdin.write('\r');
  }
  await vi.waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    kind: kind === 'answer' ? 'answer' : 'pause',
    target: kind === 'answer' ? snapshot.questions[10] : snapshot.goals[10],
  })));
});

it.each(['answer', 'goal'] as const)('keeps the %s window still until the selection crosses its top edge', async (kind) => {
  chalk.level = 1;
  const snapshot = {
    goals: Array.from({ length: 12 }, (_, index) => ({ ...goals[0]!, id: `goal-${index}`, objective: `Row ${String(index).padStart(2, '0')}` })),
    questions: Array.from({ length: 12 }, (_, index) => ({ question: questions[0]!.question, repositoryDirectory: '/fixture', goalId: `goal-${index}`, objective: `Row ${String(index).padStart(2, '0')}` })),
  };
  const { app, selected } = mount(snapshot);
  const rows = (): string[] => app.lastFrame()!.split('\n').filter((row) => row.includes('Row '));
  app.stdin.write(kind === 'answer' ? 'o' : 'g');
  await vi.waitFor(() => expect(rows()).toHaveLength(10));
  for (let move = 0; move < 20; move++) app.stdin.write('\x1b[B');
  await vi.waitFor(() => {
    expect(rows()).toHaveLength(10);
    expect(rows()[0]).toContain('Row 02');
    expect(rows().at(-1)).toContain('Row 11');
  });
  app.stdin.write('\x1b[A');
  app.stdin.write('\x1b[A');
  await vi.waitFor(() => expect(app.lastFrame()).toMatch(/\x1b\[7m[^\n]*Row 09/u));
  expect(rows()[0]).toContain('Row 02');
  for (let move = 0; move < 20; move++) app.stdin.write('\x1b[A');
  await vi.waitFor(() => {
    expect(rows()).toHaveLength(10);
    expect(rows()[0]).toContain('Row 00');
    expect(rows().at(-1)).toContain('Row 09');
  });
  app.stdin.write('\r');
  if (kind === 'goal') {
    await vi.waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.goalActions.pause', 'en')));
    app.stdin.write('\r');
  }
  await vi.waitFor(() => expect(selected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    kind: kind === 'answer' ? 'answer' : 'pause',
    target: kind === 'answer' ? snapshot.questions[0] : snapshot.goals[0],
  })));
});

it.each([1, 10])('keeps all %i inquiry rows visible when they fit in the window', async (count) => {
  const snapshot = { goals, questions: Array.from({ length: count }, (_, index) => ({
    question: questions[0]!.question, repositoryDirectory: '/fixture', goalId: `goal-${index}`, objective: `Visible inquiry ${index}`,
  })) };
  const { app } = mount(snapshot);
  app.stdin.write('o');
  await vi.waitFor(() => {
    expect(app.lastFrame()!.split('\n').filter((row) => row.includes('Visible inquiry'))).toHaveLength(count);
    expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.answer', 'en'));
    expect(app.lastFrame()).toContain(getLabel('manager.selectionHint', 'en'));
  });
});

it.each(['success', 'cancel', 'partial failure', 'deselect'] as const)('handles a Manager goal deletion batch through the goal list (%s)', async (outcome) => {
  const repositories = ['/projects/alpha', '/projects/beta', '/projects/gamma', '/projects/unselected'];
  const assignment = { kind: 'workspace' as const, workspaceId: '550e8400-e29b-41d4-a716-446655440001',
    name: 'Release', repositoryDirectories: repositories };
  const items: Extract<SnapshotDisplayItem, { kind: 'goal' }>[] = repositories.map((repositoryDirectory, index) => ({
    kind: 'goal', goal: { id: '550e8400-e29b-41d4-a716-446655440000', objective: `Release ${index + 1}`,
      repositoryDirectory, status: index === 1 && outcome !== 'success' ? 'created' : 'completed',
      executionStatus: index === 1 && outcome !== 'success' ? 'paused' : 'active', awaitingHumanMerge: false },
  }));
  const client = new ManagerClientDouble({ items: [{ kind: 'assignment', assignment }, ...items],
    state: { conversationId: conversationId(assignment), assignment, revision: 0, proposals: [], approvals: [], running: null, interrupted: false } });
  const app = render(createElement(ManagerView, { cwd: repositories[0]!, lang: 'en', client, assignment,
    initialDiagnostics: [], onExit: vi.fn() }));
  const ordered = outcome === 'success' ? items : [items[1]!, items[0]!, items[2]!, items[3]!];
  app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(app.lastFrame()).toContain(items[0]!.goal.objective));
  for (let index = 0; index < 3; index++) {
    if (index > 0) app.stdin.write(DOWN);
    app.stdin.write(' ');
    if (outcome === 'deselect' && ordered[index] === items[1]) app.stdin.write(' ');
  }
  client.change({ items: [...client.getSnapshot().items] });
  app.stdin.write(DOWN);
  app.stdin.write('d');
  const selected = ordered.slice(0, 3).filter((item) => outcome !== 'deselect' || item !== items[1]);
  await waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en'));
    for (const item of selected) expect(app.lastFrame()).toContain(item.goal.repositoryDirectory);
  });
  if (outcome === 'deselect') expect(app.lastFrame()).not.toContain(items[1]!.goal.objective);
  expect(app.lastFrame()).not.toContain(items[3]!.goal.objective);
  expect(client.commands()).toEqual([]);
  if (outcome === 'cancel') {
    app.stdin.write(ESC);
    await waitFor(() => expect(app.lastFrame()).toContain(getLabel('manager.selectionTitles.goal', 'en')));
    expect(client.commands()).toEqual([]);
    return;
  }
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  const reason = 'Only a completed or aborted goal can be deleted';
  for (let index = 0; index < selected.length; index++) {
    await waitFor(() => expect(client.commands().length).toBeGreaterThan(index));
    const receipt = await client.submit.mock.results[index]!.value;
    if (receipt.kind !== 'accepted') throw new Error('Expected accepted deletion');
    client.output({ kind: 'result', operationId: receipt.operationId,
      result: outcome === 'partial failure' && selected[index] === items[1]
        ? { kind: 'error', code: 'operation_failed', message: reason }
        : { kind: 'notice', message: getLabel('manager.goalDeleted', 'en', { goalId: selected[index]!.goal.id }) } });
  }
  expect(client.commands()).toEqual(selected.map(({ goal }) => ({
    kind: 'delete_goal', goalId: goal.id, repositoryDirectory: goal.repositoryDirectory,
  })));
  const remaining = outcome === 'partial failure' || outcome === 'deselect' ? [items[1]!, items[3]!] : [items[3]!];
  client.change({ items: [{ kind: 'assignment', assignment }, ...remaining] });
  await waitFor(() => {
    const frame = app.lastFrame()!;
    if (outcome === 'partial failure') expect(frame).toContain(reason);
    const inventory = frame.slice(frame.lastIndexOf(getLabel('manager.selectionTitles.goal', 'en')));
    for (const item of remaining) expect(inventory).toContain(item.goal.objective);
    expect(inventory).not.toContain(items[0]!.goal.objective);
    expect(inventory).not.toContain(items[2]!.goal.objective);
  });
});

it('reserves Manager screen rows for a batch confirmation and passes Enter while waiting', async () => {
  const repositories = Array.from({ length: 5 }, (_, index) => `/projects/${'long-repository-path-'.repeat(2)}${index}`);
  const assignment = { kind: 'workspace' as const, workspaceId: '550e8400-e29b-41d4-a716-446655440001',
    name: 'Release', repositoryDirectories: repositories };
  const items: Extract<SnapshotDisplayItem, { kind: 'goal' }>[] = repositories.map((repositoryDirectory, index) => ({
    kind: 'goal', goal: { id: `goal-${index}`, objective: `Goal ${index} ${'with a long objective '.repeat(4)}`,
      repositoryDirectory, status: 'completed', executionStatus: 'active', awaitingHumanMerge: false },
  }));
  const client = new ManagerClientDouble({ items: [{ kind: 'assignment', assignment }, ...items],
    state: { conversationId: conversationId(assignment), assignment, revision: 0, proposals: [], approvals: [], running: null, interrupted: false } });
  const app = render(createElement(ManagerView, { cwd: repositories[0]!, lang: 'en', client, assignment,
    initialDiagnostics: [], onExit: vi.fn() }));
  Object.defineProperties(app.stdout, {
    columns: { configurable: true, value: 48 },
    rows: { configurable: true, value: 24 },
  });
  app.stdout.emit('resize');
  app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(app.lastFrame()).toContain('Goal 0'));
  for (let index = 0; index < items.length; index++) {
    if (index > 0) app.stdin.write(DOWN);
    app.stdin.write(' ');
  }
  app.stdin.write('d');
  await waitFor(() => {
    expect(app.lastFrame()).toContain(getLabel('manager.deleteConfirmation', 'en'));
    expect(app.lastFrame()!.split('\n').length).toBeLessThanOrEqual(24);
  });

  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  await waitFor(() => expect(client.commands()).toHaveLength(1));
  app.stdin.write(ESC);
  app.stdin.write('follow-up');
  app.stdin.write(ENTER);
  await waitFor(() => expect(client.commands()).toContainEqual({ kind: 'message', text: 'follow-up' }));
});
