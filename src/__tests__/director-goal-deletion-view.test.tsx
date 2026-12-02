import { createElement } from 'react';
import { render } from 'ink-testing-library';
import { expect, it, vi } from 'vitest';
import { DirectorView } from '../features/director/DirectorView.js';
import type { SnapshotDisplayItem } from '../features/manager/snapshotChanges.js';
import type { ConversationClientSnapshot } from '../features/manager/conversationIpcClient.js';
import { conversationId } from '../infra/conversations/identity.js';
import { getLabel } from '../shared/i18n/index.js';
import { DOWN, ENTER, GOAL_MENU, ManagerClientDouble, UP, waitFor } from './helpers/manager-tui-fixtures.js';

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
    revision: 0, pending: null, approval: null, running: null, interrupted: false } });
  const app = render(createElement(DirectorView, { client, lang: 'en', startedAt: Date.now(), onExit: vi.fn() }));
  await waitFor(() => expect(app.lastFrame()).toContain(getLabel('director.inventoryShortcutHint', 'en')));
  app.stdin.write(GOAL_MENU);
  await waitFor(() => expect(app.lastFrame()).toContain(goals[0]!.goal.objective));
  return { client, app };
}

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
