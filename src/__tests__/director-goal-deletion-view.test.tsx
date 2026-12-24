import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { expect, it, vi } from 'vitest';
import { DirectorView } from '../features/director/DirectorView.js';
import type { SnapshotDisplayItem } from '../features/manager/snapshotChanges.js';
import type { ConversationClientSnapshot } from '../features/manager/conversationIpcClient.js';
import { conversationId } from '../infra/conversations/identity.js';
import { getLabel } from '../shared/i18n/index.js';
import { measureWidth } from '../shared/utils/grapheme.js';
import { stripAnsi } from '../shared/utils/text.js';
import { DOWN, ENTER, ESC, GOAL_MENU, ManagerClientDouble, UP, waitFor } from './helpers/manager-tui-fixtures.js';

type GoalItem = Extract<SnapshotDisplayItem, { kind: 'director_goal' }>;
const goalId = '550e8400-e29b-41d4-a716-446655440000';
const assignment = { kind: 'daemon' } as const;
const managerId = conversationId({ kind: 'workspace', workspaceId: '550e8400-e29b-41d4-a716-446655440001' });
const label = (name: string): string => getLabel(`director.inventory.${name}`, 'en');
const confirmation = getLabel('manager.deleteConfirmation', 'en');

function goal(repositoryDirectory: string, changes: Partial<GoalItem['goal']> = {}): GoalItem {
  return { kind: 'director_goal', managerId, goal: { id: goalId, repositoryDirectory, objective: 'Publish monthly report',
    status: 'completed', executionStatus: 'active', awaitingHumanMerge: false, ...changes } };
}

async function openGoals(...goals: GoalItem[]) {
  const client = new ManagerClientDouble({ items: goals, state: { conversationId: conversationId(assignment), assignment,
    revision: 0, proposals: [], approvals: [], running: null, interrupted: false } });
  const app = render(createElement(DirectorView, { client, lang: 'en', startedAt: Date.now(), onExit: vi.fn() }));
  await waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.inputHint', 'en', { count: '' })));
  app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(app.lastFrame()).toContain(goals[0]!.goal.objective.slice(0, 32)));
  return { client, app };
}

it('spaces the deletion warning and choices even when the warning wraps', async () => {
  const selected = goal('/projects/selected');
  const { app, client } = await openGoals(selected);
  const columns = 36;
  app.stdin.write(ESC);
  app.stdin.write('Unsent draft');
  await waitFor(() => expect(app.lastFrame()).toContain('Unsent draft'));
  app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(app.lastFrame()).toContain(label('goals')));
  const resize = (rows: number): void => {
    Object.defineProperties(app.stdout, { columns: { configurable: true, value: columns }, rows: { configurable: true, value: rows } });
    app.stdout.emit('resize');
  };
  resize(24);
  app.stdin.write('d');

  const compact = (text: string): string => text.replace(/\s+/gu, '');
  const checkLayout = (rows: number, gaps: number, interrupted = false): void => {
    const lines = stripAnsi(app.lastFrame()!).split('\n');
    const heading = lines.findIndex((line) => line.includes(confirmation));
    expect(heading).toBe(1);
    const bottom = lines.findIndex((line, index) => index > heading && line.startsWith('╰'));
    expect(lines.length).toBeLessThanOrEqual(rows);
    const dialog = lines.slice(heading, bottom);
    const body = dialog.map((line) => line.slice(1, -1).trim());
    const repo = body.indexOf(selected.goal.repositoryDirectory);
    const cancel = body.indexOf(getLabel('manager.cancelAbort', 'en'));
    expect(repo).toBeGreaterThan(0);
    expect(compact(body.slice(1, repo).join(''))).toBe(compact(`${selected.goal.objective} · ${goalId}`));
    const infoGap = gaps >= 3;
    const warningGap = gaps >= 1;
    const choicesGap = gaps >= 2;
    expect(body[repo + 1] === '').toBe(infoGap);
    expect(body[cancel - 1] === '').toBe(warningGap);
    expect(body[cancel + 2] === '').toBe(choicesGap);
    const warningRows = body.slice(repo + 1 + Number(infoGap), cancel - Number(warningGap));
    expect(warningRows.length).toBeGreaterThan(1);
    expect(compact(warningRows.join(''))).toBe(compact(label('deleteWarning')));
    expect(body[cancel + 1]).toBe(getLabel('manager.confirmDelete', 'en'));
    expect(compact(body.slice(cancel + 2 + Number(choicesGap)).join(''))).toBe(compact(label('deleteChoiceHint')));
    expect(dialog.every((line) => measureWidth(line) <= columns)).toBe(true);
    const notices = lines.slice(bottom + 1);
    if (interrupted) {
      expect(notices).toHaveLength(3);
      expect(compact(notices.join(''))).toBe(compact(getLabel('manager.conversation.interrupted', 'en')));
    } else expect(notices).toEqual([]);
  };
  await waitFor(() => checkLayout(24, 3));
  resize(15);
  await waitFor(() => checkLayout(15, 2));
  resize(14);
  await waitFor(() => checkLayout(14, 1));
  resize(13);
  await waitFor(() => checkLayout(13, 0));

  resize(16);
  await waitFor(() => checkLayout(16, 3));
  const state = client.getSnapshot().state!;
  client.output({ kind: 'pending', state: { ...state, running: null, interrupted: true } });
  await waitFor(() => checkLayout(16, 0, true));

  app.stdin.write(ENTER);
  await waitFor(() => expect(app.lastFrame()).toContain(label('goals')));
  app.stdin.write(ESC);
  await waitFor(() => expect(app.lastFrame()).toContain('Unsent draft'));
});

it.each([
  { status: 'completed' as const, executionStatus: 'active' as const },
  { status: 'created' as const, executionStatus: 'aborted' as const },
])('confirms and deletes the selected repository goal ($status/$executionStatus)', async (state) => {
  const first = goal('/projects/first-repo', state);
  const second = goal('/projects/second-repo', state);
  const { client, app } = await openGoals(first, second);
  app.stdin.write(DOWN);
  app.stdin.write('d');
  await waitFor(() => {
    const frame = app.lastFrame()!;
    expect(frame).toContain(confirmation);
    expect(frame).toContain(second.goal.repositoryDirectory);
    expect(frame).toContain(goalId);
  });
  app.stdin.write(ENTER);
  await waitFor(() => expect(app.lastFrame()).toContain(label('deleteHint')));
  expect(client.commands()).toEqual([]);

  app.stdin.write('d');
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  await waitFor(() => expect(app.lastFrame()).toContain(label('deleteWaiting')));
  app.stdin.write('d');
  const operationId = await client.operation();
  expect(client.commands()).toEqual([{ kind: 'delete_director_goal',
    target: { goalId, repositoryDirectory: second.goal.repositoryDirectory, managerId } }]);
  expect(app.lastFrame()).toContain('second-repo');
  const message = getLabel('manager.goalDeleted', 'en', { goalId });
  client.output({ kind: 'result', operationId, result: { kind: 'notice', message } });
  await waitFor(() => {
    const frame = app.lastFrame()!;
    expect(frame).toContain(message);
    expect(frame).toContain('first-repo');
    expect(frame).not.toContain('second-repo');
  });
  client.change({ items: [first] });
  app.stdin.write(UP);
  await waitFor(() => expect(app.lastFrame()).toContain(label('deleteHint')));
});

it.each([
  { status: 'created' as const, executionStatus: 'active' as const },
  { status: 'created' as const, executionStatus: 'paused' as const },
  { status: 'awaiting_merge' as const, executionStatus: 'active' as const, awaitingHumanMerge: true },
])('offers detail and bulk selection without single deletion for an unfinished goal ($status/$executionStatus)', async (state) => {
  const { client, app } = await openGoals(goal('/projects/live-repo', state));
  expect(app.lastFrame()).not.toContain(`${label('listHint')} / ${label('deleteHint')}`);
  expect(app.lastFrame()).toContain(getLabel('manager.goalBatchSelectHint', 'en', { count: '0' }));
  app.stdin.write('d');
  expect(app.lastFrame()).not.toContain(confirmation);
  app.stdin.write(ENTER);
  await waitFor(() => expect(app.lastFrame()).toContain(goalId));
  expect(client.commands()).toEqual([]);
});

const original = goal('/projects/selected-repo');
const changes: Record<string, Partial<ConversationClientSnapshot>> = {
  disconnected: { connection: 'disconnected' },
  incomplete: { readStatus: 'incomplete' },
  reassigned: { items: [{ ...original, managerId: conversationId({ kind: 'repository',
    repositoryDirectory: original.goal.repositoryDirectory }) }] },
  removed: { items: [goal('/projects/other-repo')] },
};
it.each(Object.entries(changes))('rejects confirmation when the displayed target becomes %s', async (_name, change) => {
  const { client, app } = await openGoals(original);
  app.stdin.write('d');
  await waitFor(() => expect(app.lastFrame()).toContain(confirmation));
  app.stdin.write(DOWN);
  client.change(change);
  app.stdin.write(ENTER);
  await waitFor(() => expect(app.lastFrame()).toContain(label('deleteStale')));
  expect(client.commands()).toEqual([]);
});

it('recovers the deletion rejection by operation ID after reconnecting', async () => {
  const { client, app } = await openGoals(original);
  app.stdin.write('d');
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  await waitFor(() => expect(app.lastFrame()).toContain(label('deleteWaiting')));
  const operationId = await client.operation();
  client.change({ connection: 'disconnected', readStatus: 'incomplete' });
  const rejection = 'Referenced by Epic release';
  client.change({ connection: 'connected', readStatus: 'complete', items: [original,
    { kind: 'turn_result', operationId: 'unrelated-operation', acceptedSequence: 1, result: { kind: 'notice', message: 'Unrelated' } },
    { kind: 'turn_result', operationId, acceptedSequence: 2, result: { kind: 'error', code: 'operation_failed', message: rejection } },
  ] });
  await waitFor(() => {
    const frame = app.lastFrame()!;
    expect(frame).toContain(rejection);
    expect(frame).toContain('selected-repo');
    expect(frame).toContain(label('deleteHint'));
    expect(frame).not.toContain(label('deleteWaiting'));
  });
  expect(client.commands()).toHaveLength(1);
});

async function selectBatch(app: Awaited<ReturnType<typeof openGoals>>['app'], count: number): Promise<void> {
  for (let index = 0; index < count; index++) {
    if (index > 0) app.stdin.write(DOWN);
    app.stdin.write(' ');
  }
  app.stdin.write('d');
  await waitFor(() => expect(app.lastFrame()).toContain(confirmation));
}

it('keeps conversation input available after closing a goal list with marked goals', async () => {
  const { client, app } = await openGoals(goal('/projects/selected'));
  app.stdin.write(' ');
  app.stdin.write(ESC);
  app.stdin.write('d');
  app.stdin.write('raft');
  await waitFor(() => {
    expect(app.lastFrame()).toContain('draft');
    expect(app.lastFrame()).not.toContain(confirmation);
  });
  expect(client.commands()).toEqual([]);
  app.stdin.write(GOAL_MENU);
  app.stdin.write('d');
  await waitFor(() => expect(app.lastFrame()).toContain(confirmation));
  expect(client.commands()).toEqual([]);
});

it('routes conversation input after closing the goal list while batch deletion is waiting', async () => {
  const { client, app } = await openGoals(goal('/projects/selected'));
  app.stdin.write(' ');
  app.stdin.write('d');
  await waitFor(() => expect(app.lastFrame()).toContain(confirmation));
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  await waitFor(() => expect(client.commands()).toHaveLength(1));

  app.stdin.write(ESC);
  await waitFor(() => expect(app.lastFrame()).not.toContain('Goals · 1'));
  app.stdin.write('d');
  app.stdin.write('raft');
  app.stdin.write(ENTER);
  await waitFor(() => expect(client.commands()).toContainEqual({ kind: 'message', text: 'draft' }));
});

it('reserves notification rows around a long batch confirmation', async () => {
  const items = Array.from({ length: 5 }, (_, index) => goal(`/projects/${'long-repository-path-'.repeat(2)}${index}`,
    { objective: `Goal ${index} ${'long objective '.repeat(3)}` }));
  const { client, app } = await openGoals(...items);
  Object.defineProperties(app.stdout, {
    columns: { configurable: true, value: 48 },
    rows: { configurable: true, value: 24 },
  });
  app.stdout.emit('resize');
  for (let index = 0; index < items.length; index++) {
    if (index > 0) app.stdin.write(DOWN);
    app.stdin.write(' ');
  }
  app.stdin.write('d');
  await waitFor(() => expect(app.lastFrame()).toContain(confirmation));
  const error = `Unable to refresh the current goal inventory: ${'details '.repeat(16)}`;
  client.change({ connection: 'disconnected', readStatus: 'incomplete', error });
  await waitFor(() => {
    const frame = stripAnsi(app.lastFrame()!);
    const compact = (text: string): string => text.replace(/\s+/gu, '');
    expect(frame.split('\n').length).toBeLessThanOrEqual(24);
    expect(compact(frame)).toContain(compact(getLabel('manager.conversation.disconnected', 'en')));
    expect(compact(frame)).toContain(compact(getLabel('manager.conversation.incomplete', 'en')));
    expect(compact(frame)).toContain(compact(error));
    expect(compact(frame)).toContain('long-repository-path');
  });
});

it('retains marked goals across list pages and confirms targets from both pages', async () => {
  const items = Array.from({ length: 14 }, (_, index) => goal(`/projects/page-${index}`, { objective: `Goal on page ${index}` }));
  const { client, app } = await openGoals(...items);
  app.stdin.write(' ');
  app.stdin.write('\x1b[6~');
  await waitFor(() => expect(app.lastFrame()).not.toContain(items[0]!.goal.objective));
  app.stdin.write(' ');
  app.stdin.write('d');
  await waitFor(() => {
    expect(app.lastFrame()).toContain(confirmation);
    expect(app.lastFrame()).toContain(items[0]!.goal.repositoryDirectory);
    expect(app.lastFrame()).toContain(items[6]!.goal.repositoryDirectory);
  });
  app.stdin.write(ESC);
  expect(client.commands()).toEqual([]);
});

it.each([false, true])('deletes the confirmed selection and keeps unselected goals (deselect middle=%s)', async (deselect) => {
  const items = ['Alpha', 'Beta', 'Gamma', 'Unselected'].map((name, index) => goal(`/projects/${name.toLowerCase()}`, {
    id: `550e8400-e29b-41d4-a716-44665544000${index}`, objective: `${name} objective`,
  }));
  const { client, app } = await openGoals(...items);
  app.stdin.write(' ');
  app.stdin.write(DOWN);
  app.stdin.write(' ');
  if (deselect) app.stdin.write(' ');
  app.stdin.write(DOWN);
  app.stdin.write(' ');
  app.stdin.write(DOWN);
  app.stdin.write('d');
  const selected = deselect ? [items[0]!, items[2]!] : items.slice(0, 3);
  await waitFor(() => {
    expect(app.lastFrame()).toContain(confirmation);
    for (const item of selected) {
      expect(app.lastFrame()).toContain(item.goal.objective);
      expect(app.lastFrame()).toContain(item.goal.repositoryDirectory);
      expect(app.lastFrame()).toContain(item.goal.id);
    }
  });
  expect(app.lastFrame()).not.toContain(items[3]!.goal.objective);
  if (deselect) expect(app.lastFrame()).not.toContain(items[1]!.goal.objective);
  expect(client.commands()).toEqual([]);
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  app.stdin.write(ENTER);
  for (const [index, item] of selected.entries()) {
    await waitFor(() => expect(client.commands().length).toBeGreaterThan(index));
    const receipt = await client.submit.mock.results[index]!.value;
    if (receipt.kind !== 'accepted') throw new Error('Expected accepted deletion');
    client.output({ kind: 'result', operationId: receipt.operationId, result: { kind: 'notice',
      message: getLabel('manager.goalDeleted', 'en', { goalId: item.goal.id }) } });
  }
  await waitFor(() => expect(client.commands()).toEqual(selected.map(({ goal, managerId }) => ({
    kind: 'delete_director_goal', target: { managerId, repositoryDirectory: goal.repositoryDirectory, goalId: goal.id },
  }))));
  const remaining = items.filter((item) => !selected.includes(item));
  client.change({ items: remaining });
  await waitFor(() => {
    const inventory = app.lastFrame()!.slice(app.lastFrame()!.lastIndexOf(label('goals')));
    for (const item of remaining) expect(inventory).toContain(item.goal.objective);
    for (const item of selected) expect(inventory).not.toContain(item.goal.objective);
  });
});

it.each([ENTER, ESC])('sends no deletion when the batch confirmation is cancelled with %j', async (cancel) => {
  const items = [goal('/projects/first'), goal('/projects/second', { status: 'created', executionStatus: 'paused' })];
  const { client, app } = await openGoals(...items);
  await selectBatch(app, 2);
  expect(app.lastFrame()).toContain(items[0]!.goal.repositoryDirectory);
  expect(app.lastFrame()).toContain(items[1]!.goal.repositoryDirectory);
  expect(client.commands()).toEqual([]);
  app.stdin.write(cancel);
  await waitFor(() => expect(app.lastFrame()).toContain(label('goals')));
  expect(client.commands()).toEqual([]);
});

it('keeps the failed target and its reason while deleting later selected goals', async () => {
  const items = ['first', 'blocked', 'last'].map((name) => goal(`/projects/${name}`, { objective: `${name} objective`,
    ...(name === 'blocked' ? { status: 'created', executionStatus: 'paused' } : {}) }));
  const unselected = goal('/projects/unselected');
  const { client, app } = await openGoals(...items, unselected);
  await selectBatch(app, 3);
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  const reason = 'Only a completed or aborted goal can be deleted';
  for (let index = 0; index < items.length; index++) {
    await waitFor(() => expect(client.commands().length).toBeGreaterThan(index));
    const receipt = await client.submit.mock.results[index]!.value;
    if (receipt.kind !== 'accepted') throw new Error('Expected accepted deletion');
    client.output({ kind: 'result', operationId: receipt.operationId, result: index === 1
      ? { kind: 'error', code: 'operation_failed', message: reason }
      : { kind: 'notice', message: getLabel('manager.goalDeleted', 'en', { goalId }) } });
  }
  client.change({ items: [items[1]!, unselected] });
  await waitFor(() => {
    expect(app.lastFrame()).toContain(reason);
    expect(app.lastFrame()).toContain('blocked');
    expect(app.lastFrame()).toContain('unselected');
  });
  expect(client.commands()).toEqual(items.map(({ goal, managerId }) => ({ kind: 'delete_director_goal',
    target: { goalId: goal.id, repositoryDirectory: goal.repositoryDirectory, managerId } })));
});

it('continues with the next target after a submission is rejected', async () => {
  const items = [goal('/projects/rejected'), goal('/projects/accepted')];
  const { client, app } = await openGoals(...items);
  const reason = 'Deletion request was rejected';
  client.submit.mockResolvedValueOnce({ kind: 'error', code: 'invalid_input', message: reason });
  await selectBatch(app, 2);
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  await waitFor(() => expect(client.commands()).toHaveLength(2));
  const operationId = await client.operation();
  client.output({ kind: 'result', operationId, result: { kind: 'notice',
    message: getLabel('manager.goalDeleted', 'en', { goalId }) } });
  await waitFor(() => {
    expect(app.lastFrame()).toContain(reason);
    expect(app.lastFrame()).toContain('rejected');
  });
  expect(client.commands()).toEqual(items.map(({ goal, managerId }) => ({ kind: 'delete_director_goal',
    target: { goalId: goal.id, repositoryDirectory: goal.repositoryDirectory, managerId } })));
});

it('recovers batch results by operation ID after reconnecting without repeating requests or reasons', async () => {
  const items = [goal('/projects/first'), goal('/projects/second')];
  const { client, app } = await openGoals(...items);
  await selectBatch(app, 2);
  app.stdin.write(DOWN);
  app.stdin.write(ENTER);
  const saved: Extract<SnapshotDisplayItem, { kind: 'turn_result' }>[] = [];
  const reason = 'Referenced by Epic retained-release';
  for (let index = 0; index < items.length; index++) {
    await waitFor(() => expect(client.commands().length).toBeGreaterThan(index));
    const receipt = await client.submit.mock.results[index]!.value;
    if (receipt.kind !== 'accepted') throw new Error('Expected accepted deletion');
    client.change({ connection: 'disconnected', readStatus: 'incomplete' });
    const result = index === 0 ? { kind: 'error' as const, code: 'operation_failed' as const, message: reason }
      : { kind: 'notice' as const, message: getLabel('manager.goalDeleted', 'en', { goalId }) };
    saved.push({ kind: 'turn_result', operationId: receipt.operationId, acceptedSequence: index + 2, result });
    client.change({ connection: 'connected', readStatus: 'complete', items: [...items,
      { kind: 'turn_result', operationId: '550e8400-e29b-41d4-a716-446655440099', acceptedSequence: 1,
        result: { kind: 'notice', message: 'Unrelated operation completed' } }, ...saved] });
    if (index === 0) await waitFor(() => expect(app.lastFrame()).toContain(reason));
    client.output({ kind: 'result', operationId: receipt.operationId, result });
  }
  client.change({ items: [items[0]!, ...saved] });
  await waitFor(() => {
    expect(app.lastFrame()!.split(reason)).toHaveLength(2);
    expect(app.lastFrame()).toContain('/projects/first');
  });
  expect(client.commands()).toEqual(items.map(({ goal, managerId }) => ({ kind: 'delete_director_goal',
    target: { goalId: goal.id, repositoryDirectory: goal.repositoryDirectory, managerId } })));
});
