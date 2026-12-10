import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { ConversationClientSnapshot } from '../features/manager/conversationIpcClient.js';
import { orderSnapshotItems, snapshotItemKey, type SnapshotDisplayItem } from '../features/manager/snapshotChanges.js';
import { conversationId } from '../infra/conversations/identity.js';
import { createInquiry } from '../infra/goals/inquiry.js';
import { conversationLog, dashboardId, directorInventory, displayInventory, type DirectorGoal, type DirectorInquiry } from '../features/web-ui/director-view-data.js';

function snapshot(items: SnapshotDisplayItem[]): ConversationClientSnapshot {
  return {
    state: null, connection: 'connected', readStatus: 'complete', error: null,
    items: orderSnapshotItems(new Map(items.map((item) => [snapshotItemKey(item), item]))),
  };
}

function notice(index: number): SnapshotDisplayItem {
  return {
    kind: 'display_event',
    event: { id: `notice-${index}`, message: `通知 ${index}` },
    directorNotificationRecordedAt: new Date(Date.UTC(2026, 11, 8, 0, index)).toISOString(),
  };
}

function messages(count: number): SnapshotDisplayItem[] {
  return Array.from({ length: count }, (_, index) => ({
    kind: 'user_message', operationId: `turn-${index}`, message: `発言 ${index}`, acceptedSequence: index + 1, pending: false,
  }));
}

it('retains recent notices by their recorded time and recent turn activity in a full agent log', () => {
  const tool: SnapshotDisplayItem = {
    kind: 'tool_history', acceptedSequence: 120,
    history: {
      operationId: 'turn-119', generation: 1, finished: true,
      history: { entries: [{ key: 'read', tool: 'Read', input: {}, output: '', status: 'success', association: 'matched' }] },
    },
  };
  const notices = Array.from({ length: 30 }, (_, index) => notice(index)).reverse();

  const { events } = conversationLog(snapshot([...notices, ...messages(120), tool]));

  expect(events).toHaveLength(100);
  const visibleNotices = events.filter(({ type }) => type === '通知');
  expect(visibleNotices.map(({ message }) => message)).toEqual(Array.from({ length: 20 }, (_, index) => `通知 ${index + 10}`));
  expect(visibleNotices.at(-1)?.timestamp).toBe('2026-12-08T00:29:00.000Z');
  expect(events.slice(-2)).toEqual([
    { type: 'あなた', message: '発言 119' },
    { type: 'ツール', message: 'Read', status: 'success' },
  ]);
});

it('uses the available space when one part of the agent log is short', () => {
  const notices = Array.from({ length: 110 }, (_, index) => notice(index)).reverse();

  const combined = conversationLog(snapshot([...notices, ...messages(1)])).events;
  const withoutNotices = conversationLog(snapshot(messages(120))).events;

  expect(combined).toHaveLength(100);
  expect(combined[0]?.message).toBe('通知 11');
  expect(combined.at(-1)?.message).toBe('発言 0');
  expect(withoutNotices).toHaveLength(100);
  expect(withoutNotices[0]?.message).toBe('発言 20');
});

it('links an inquiry only to the matching goal in its assigned repository', () => {
  const goalId = randomUUID();
  const repositories = [resolve('first-project'), resolve('second-project')];
  const manager = { kind: 'workspace' as const, workspaceId: randomUUID(), name: 'Example', repositoryDirectories: repositories };
  const goals = repositories.map((repositoryDirectory): DirectorGoal => ({
    kind: 'director_goal', managerId: conversationId(manager),
    goal: { id: goalId, repositoryDirectory, objective: 'Example goal', status: 'created',
      executionStatus: 'active', awaitingHumanMerge: false },
  }));
  const inquiry: DirectorInquiry = {
    kind: 'inquiry', inquiry: {
      target: { goalId, repositoryDirectory: repositories[1]! },
      question: createInquiry({ body: 'Does the second project pass?' }),
    },
  };
  const state = snapshot([{ kind: 'director_manager', manager }, ...goals, inquiry]);
  const inventory = displayInventory(directorInventory(state));

  expect(inventory.inquiries[0]?.goal).toBe(dashboardId(snapshotItemKey(goals[1]!)));
  expect(inventory.inquiries[0]?.goal).not.toBe(dashboardId(snapshotItemKey(goals[0]!)));
  expect(displayInventory(directorInventory({ ...state, readStatus: 'incomplete' })).inquiries[0]?.goal).toBeUndefined();
  expect(displayInventory(directorInventory(snapshot([{
    kind: 'director_manager', manager: { ...manager, repositoryDirectories: [repositories[0]!] },
  }, ...goals, inquiry]))).inquiries[0]?.goal).toBeUndefined();
});
