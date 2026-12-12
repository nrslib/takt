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
  await waitFor(() => expect(app.lastFrame()).toContain(goals[0]!.goal.objective));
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
])('offers detail and no deletion for an unfinished goal ($status/$executionStatus)', async (state) => {
  const { client, app } = await openGoals(goal('/projects/live-repo', state));
  expect(app.lastFrame()).not.toContain(label('deleteHint'));
  app.stdin.write('d');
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
