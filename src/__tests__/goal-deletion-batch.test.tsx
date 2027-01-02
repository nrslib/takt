import { createElement, useSyncExternalStore } from 'react';
import { Text, useInput } from 'ink';
import { render } from 'ink-testing-library';
import { expect, it, vi } from 'vitest';
import { GoalDeletionBatchDialog } from '../features/manager/GoalDeletionBatchDialog.js';
import type { ConversationClientSnapshot } from '../features/manager/conversationIpcClient.js';
import type { OperationResult } from '../features/manager/conversationPort.js';
import { goalDeletionTargetKey, useGoalDeletionBatch, type GoalDeletionTarget } from '../features/manager/useGoalDeletionBatch.js';
import { DOWN, ENTER, ManagerClientDouble, waitFor } from './helpers/manager-tui-fixtures.js';

function fixture(repositoryDirectories: readonly string[] = ['/first', '/second']) {
  const client = new ManagerClientDouble();
  const targets: GoalDeletionTarget[] = repositoryDirectories.map((repositoryDirectory) => ({
    managerId: client.getSnapshot().state!.conversationId,
    goal: { id: 'same-id', objective: repositoryDirectory, repositoryDirectory, status: 'completed', executionStatus: 'active' },
  }));
  client.change({ items: targets.map(({ goal }) => ({ kind: 'goal', goal: { ...goal, awaitingHumanMerge: false } })) });
  const report = vi.fn();
  const unhandledReturn = vi.fn();
  let batch!: ReturnType<typeof useGoalDeletionBatch>;
  function Probe() {
    const snapshot = useSyncExternalStore(client.subscribe, client.getSnapshot);
    batch = useGoalDeletionBatch(client, snapshot, 'en', report, client.refresh);
    useInput((_input, key) => { if (!batch.handleInput(key) && key.return) unhandledReturn(); });
    return <Text>{batch.confirmation === null ? 'list' : 'confirm'} {snapshot.connection}/{snapshot.readStatus}</Text>;
  }
  const app = render(createElement(Probe));
  return { client, targets, report, unhandledReturn, app, batch: () => batch };
}

it('keeps manager, repository and goal identity distinct and copies confirmation targets', async () => {
  const f = fixture();
  expect(new Set([...f.targets, { ...f.targets[0]!, managerId: 'other' }].map(goalDeletionTargetKey)).size).toBe(3);
  f.batch().open([...f.targets, f.targets[0]!]);
  await waitFor(() => expect(f.app.lastFrame()).toContain('confirm'));
  f.targets[0]!.goal.objective = 'changed after opening';
  expect(f.batch().confirmation!.targets[0]!.goal.objective).toBe('/first');
  expect(f.batch().confirmation!.targets).toHaveLength(2);
  f.app.stdin.write(ENTER);
  await waitFor(() => expect(f.app.lastFrame()).toContain('list'));
  expect(f.client.commands()).toEqual([]);
});

it('continues after unknown acceptance without resending and ignores duplicate terminal results', async () => {
  const f = fixture();
  f.client.submit.mockRejectedValueOnce(new Error('Connection lost before receipt'));
  f.batch().open(f.targets);
  await waitFor(() => expect(f.app.lastFrame()).toContain('confirm'));
  f.app.stdin.write(DOWN); f.app.stdin.write(ENTER);
  await waitFor(() => expect(f.client.commands()).toHaveLength(2));
  const operation = await f.client.operation();
  expect(f.batch().observeResult('unrelated', { kind: 'notice', message: 'Other result' })).toBe(false);
  f.batch().observeResult(operation, { kind: 'notice', message: 'Deleted second' });
  f.batch().observeResult(operation, { kind: 'notice', message: 'Deleted second' });
  await waitFor(() => expect(f.batch().deleted.has(goalDeletionTargetKey(f.targets[1]!))).toBe(true));
  expect(f.report.mock.calls.filter(([message]) => message.includes('Deleted second'))).toHaveLength(1);
  expect(f.report.mock.calls[0]![0]).toContain('Connection lost before receipt');
  expect(f.client.commands()).toEqual(f.targets.map(({ goal }) => ({ kind: 'delete_goal', goalId: goal.id, repositoryDirectory: goal.repositoryDirectory })));
});

it('refuses a stale confirmed target and still processes the next target', async () => {
  const f = fixture();
  f.batch().open(f.targets);
  await waitFor(() => expect(f.app.lastFrame()).toContain('confirm'));
  f.client.change({ items: f.client.getSnapshot().items.slice(1) });
  f.app.stdin.write(DOWN); f.app.stdin.write(ENTER);
  await waitFor(() => expect(f.client.commands()).toHaveLength(1));
  expect(f.client.commands()[0]).toMatchObject({ repositoryDirectory: '/second' });
  expect(f.report.mock.calls[0]![0]).toContain('/first');
});

it('does not submit unsent targets after the owning screen unmounts', async () => {
  const f = fixture();
  f.batch().open(f.targets);
  await waitFor(() => expect(f.app.lastFrame()).toContain('confirm'));
  f.app.stdin.write(DOWN); f.app.stdin.write(ENTER);
  await waitFor(() => expect(f.client.commands()).toHaveLength(1));
  const operation = await f.client.operation();
  f.app.unmount();
  f.batch().observeResult(operation, { kind: 'notice', message: 'Deleted' });
  expect(f.client.commands()).toHaveLength(1);
});

async function approve(f: ReturnType<typeof fixture>): Promise<void> {
  f.batch().open(f.targets);
  await waitFor(() => expect(f.app.lastFrame()).toContain('confirm'));
  f.app.stdin.write(DOWN); f.app.stdin.write(ENTER);
  await waitFor(() => expect(f.client.commands()).toHaveLength(1));
}

it('passes Enter through while a batch result is pending', async () => {
  const f = fixture();
  await approve(f);
  f.app.stdin.write(ENTER);
  expect(f.unhandledReturn).toHaveBeenCalledOnce();
});

function disconnectFirstSubmission(f: ReturnType<typeof fixture>): void {
  f.client.submit.mockImplementationOnce(async () => {
    f.client.change({ connection: 'disconnected', readStatus: 'incomplete', error: 'Connection lost before receipt' });
    throw new Error('Connection lost before receipt');
  });
}

it.each<Pick<ConversationClientSnapshot, 'connection' | 'readStatus'>>([
  { connection: 'connecting', readStatus: 'complete' },
  { connection: 'connected', readStatus: 'reading' },
  { connection: 'connected', readStatus: 'incomplete' },
])('keeps unsent targets queued through $connection/$readStatus and resumes once the snapshot is available', async (unavailable) => {
  const f = fixture();
  disconnectFirstSubmission(f);
  await approve(f);
  await waitFor(() => expect(f.app.lastFrame()).toContain('disconnected/incomplete'));
  expect(f.client.commands()).toHaveLength(1);
  expect(f.report).toHaveBeenCalledTimes(1);
  expect(f.report.mock.calls[0]![0]).toContain('/first');
  expect(f.report.mock.calls[0]![0]).toContain('Connection lost before receipt');
  expect(f.batch().busy).toBe(true);
  expect(f.batch().deleted.size).toBe(0);

  f.client.change(unavailable);
  await waitFor(() => expect(f.app.lastFrame()).toContain(`${unavailable.connection}/${unavailable.readStatus}`));
  expect(f.client.commands()).toHaveLength(1);
  expect(f.report).toHaveBeenCalledTimes(1);
  expect(f.batch().busy).toBe(true);

  f.client.change({ connection: 'connected', readStatus: 'complete', error: null });
  await waitFor(() => expect(f.client.commands()).toHaveLength(2));
  const operationId = await f.client.operation();
  f.client.change({ items: [...f.client.getSnapshot().items] });
  f.batch().observeResult(operationId, { kind: 'notice', message: 'Deleted second' });
  f.batch().observeResult(operationId, { kind: 'notice', message: 'Deleted second' });
  await waitFor(() => expect(f.batch().busy).toBe(false));
  expect(f.client.commands()).toEqual(f.targets.map(({ goal }) => ({
    kind: 'delete_goal', goalId: goal.id, repositoryDirectory: goal.repositoryDirectory,
  })));
  expect([...f.batch().deleted]).toEqual([goalDeletionTargetKey(f.targets[1]!)]);
  expect(f.report).toHaveBeenCalledTimes(2);
  expect(f.report.mock.calls[1]![0]).toContain('/second');
  expect(f.report.mock.calls[1]![0]).toContain('Deleted second');
});

it.each(['missing', 'changed'] as const)('rejects a %s target after reconnecting and continues with the next confirmed target', async (change) => {
  const f = fixture(['/first', '/second', '/third']);
  disconnectFirstSubmission(f);
  await approve(f);
  await waitFor(() => expect(f.app.lastFrame()).toContain('disconnected/incomplete'));
  expect(f.report).toHaveBeenCalledTimes(1);
  const items = f.client.getSnapshot().items.flatMap((item) => {
    if (item.kind !== 'goal' || item.goal.repositoryDirectory !== '/second') return [item];
    return change === 'missing' ? [] : [{ ...item, goal: { ...item.goal, objective: 'changed' } }];
  });
  f.client.change({ connection: 'connected', readStatus: 'complete', error: null, items });
  await waitFor(() => expect(f.client.commands()).toHaveLength(2));
  expect(f.client.commands()).toEqual([
    { kind: 'delete_goal', goalId: 'same-id', repositoryDirectory: '/first' },
    { kind: 'delete_goal', goalId: 'same-id', repositoryDirectory: '/third' },
  ]);
  expect(f.report).toHaveBeenCalledTimes(2);
  const stale = f.report.mock.calls[1]![0];
  expect(stale).toContain('/second');
  expect(stale).not.toBe(f.report.mock.calls[0]![0]);
  expect(stale.split('\n').at(-1)!.length).toBeGreaterThan(0);
  const operationId = await f.client.operation();
  f.client.change({ items: [...items] });
  f.batch().observeResult(operationId, { kind: 'notice', message: 'Deleted third' });
  await waitFor(() => expect(f.batch().busy).toBe(false));
  expect(f.client.commands()).toHaveLength(2);
  expect(f.report).toHaveBeenCalledTimes(3);
  expect([...f.batch().deleted]).toEqual([goalDeletionTargetKey(f.targets[2]!)]);
});

it.each(['notice', 'error'] as const)('restores a saved %s result before resuming and ignores repeated snapshots', async (kind) => {
  const f = fixture();
  await approve(f);
  const operationId = await f.client.operation();
  f.client.change({ connection: 'disconnected', readStatus: 'incomplete' });
  await waitFor(() => expect(f.app.lastFrame()).toContain('disconnected/incomplete'));
  f.client.change({ connection: 'connected', readStatus: 'complete' });
  await waitFor(() => expect(f.app.lastFrame()).toContain('connected/complete'));
  expect(f.client.commands()).toHaveLength(1);
  expect(f.report).not.toHaveBeenCalled();
  expect(f.batch().busy).toBe(true);

  const result: OperationResult = kind === 'notice' ? { kind, message: 'Deleted first' }
    : { kind, code: 'operation_failed', message: 'First is referenced by an Epic' };
  const items = [...f.client.getSnapshot().items,
    { kind: 'turn_result' as const, operationId, acceptedSequence: 1, result }];
  f.client.change({ items });
  await waitFor(() => expect(f.client.commands()).toHaveLength(2));
  f.client.change({ items: [...items] });
  f.batch().observeResult(operationId, result);
  const secondOperationId = await f.client.operation();
  f.batch().observeResult(secondOperationId, { kind: 'notice', message: 'Deleted second' });
  await waitFor(() => expect(f.batch().busy).toBe(false));
  expect(f.client.commands()).toHaveLength(2);
  expect(f.report).toHaveBeenCalledTimes(2);
  expect(f.report.mock.calls[0]![0]).toContain('/first');
  expect(f.report.mock.calls[0]![0]).toContain(result.message);
  expect(f.batch().deleted.has(goalDeletionTargetKey(f.targets[0]!))).toBe(kind === 'notice');
  expect(f.batch().deleted.has(goalDeletionTargetKey(f.targets[1]!))).toBe(true);
});

it.each(['notice', 'error'] as const)('reports a live %s result and processes the next target', async (kind) => {
  const f = fixture();
  await approve(f);
  const operationId = await f.client.operation();
  const result: OperationResult = kind === 'notice' ? { kind, message: 'Deleted first' }
    : { kind, code: 'operation_failed', message: 'First is referenced by an Epic' };
  f.batch().observeResult(operationId, result);
  await waitFor(() => expect(f.client.commands()).toHaveLength(2));
  const secondOperationId = await f.client.operation();
  f.batch().observeResult(secondOperationId, { kind: 'notice', message: 'Deleted second' });
  await waitFor(() => expect(f.batch().busy).toBe(false));
  expect(f.report.mock.calls[0]![0]).toContain('/first');
  expect(f.report.mock.calls[0]![0]).toContain(result.message);
  expect(f.batch().deleted.has(goalDeletionTargetKey(f.targets[0]!))).toBe(kind === 'notice');
  expect(f.batch().deleted.has(goalDeletionTargetKey(f.targets[1]!))).toBe(true);
});

it('does not resume disconnected queued targets after the owning screen unmounts', async () => {
  const f = fixture();
  disconnectFirstSubmission(f);
  await approve(f);
  await waitFor(() => expect(f.app.lastFrame()).toContain('disconnected/incomplete'));
  expect(f.batch().busy).toBe(true);
  expect(f.report).toHaveBeenCalledTimes(1);
  f.app.unmount();
  f.client.change({ connection: 'connected', readStatus: 'complete', error: null });
  expect(f.client.commands()).toHaveLength(1);
  expect(f.report).toHaveBeenCalledTimes(1);
});

it('scrolls every wrapped target line in a long confirmation and can return to the beginning', async () => {
  const targets: GoalDeletionTarget[] = Array.from({ length: 12 }, (_, index) => ({ managerId: `manager-${index}`,
    goal: { id: `goal-${index}`, objective: `Objective ${index}`, repositoryDirectory: `/long/path/to/repository/${index}`,
      status: 'completed', executionStatus: 'active' } }));
  const app = render(<GoalDeletionBatchDialog targets={targets} approve={false} columns={32} rows={18} lang="en" />);
  await waitFor(() => expect(app.lastFrame()).toContain('Objective 0'));
  for (let index = 0; index < 30; index++) app.stdin.write('\x1b[6~');
  await waitFor(() => expect(app.lastFrame()).toContain('manager-11'));
  expect(app.lastFrame()!.split('\n').length).toBeLessThanOrEqual(18);
  for (let index = 0; index < 30; index++) app.stdin.write('\x1b[5~');
  await waitFor(() => expect(app.lastFrame()).toContain('Objective 0'));
});
