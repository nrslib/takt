import { createElement, useState, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Text } from 'ink';
import { cleanup, render } from 'ink-testing-library';
import { afterEach, expect, it, vi } from 'vitest';
import type { DirectorCommand, Goal } from '../features/web-ui/director-api.js';
type Submission = { phase: 'failed' | 'completed'; message: string }
  | { phase: 'acceptance-unconfirmed'; message: string; command: Extract<DirectorCommand, { kind: 'delete-goal' }> };
type Deletion = { selected: ReadonlyMap<string, Goal>; confirmation: readonly Goal[] | null; working: boolean;
  canConfirm: boolean; deleted: ReadonlySet<string>; failures: readonly { goal: Goal; message: string }[];
  canSelect(goal: Goal): boolean; toggle(goal: Goal): void; openConfirmation(): void; cancelConfirmation(): void; approve(): void;
  controls(id: string): { message?: string; delete(goal: Goal, confirmation: string): void; recheck?: () => void; release?: () => void } };
// Load browser code at runtime so its DOM types do not enter the Node test type-checking project.
const modulePath = '../../web-ui/src/features/goal-controls/goal-deletion.tsx';
const { GoalDeletionBatchActions, GoalDeletionBatchConfirmation, GoalDeletionCheckbox, useGoalDeletion } = await import(modulePath) as {
  useGoalDeletion(available: boolean, refresh: () => void, goals: readonly Goal[], inventoryAvailable: boolean): Deletion;
  GoalDeletionBatchActions(props: { deletion: Deletion }): ReactNode;
  GoalDeletionBatchConfirmation(props: { deletion: Deletion }): ReactNode;
  GoalDeletionCheckbox(props: { goal: Goal; deletion: Deletion }): ReactNode;
};

const doubles = vi.hoisted(() => ({ submit: vi.fn<(id: string) => Promise<Submission>>(),
  recheck: vi.fn<(id: string) => Promise<Submission>>(), calls: vi.fn() }));
vi.mock('../../web-ui/src/shared/markdown-view.js', () => ({ markdownPreview: (text: string) => text }));
vi.mock('../../web-ui/src/shared/operations.js', async (original) => ({
  ...await original<Record<string, unknown>>(),
  useDirectorOperations: () => {
    const [submissions, setSubmissions] = useState<ReadonlyMap<string, Submission | { phase: 'sending'; message: string }>>(new Map());
    return { submissions, submit: async (id: string, command: unknown) => {
      doubles.calls(id, command);
      setSubmissions((current) => new Map(current).set(id, { phase: 'sending', message: '送信中' }));
      const result = await doubles.submit(id);
      setSubmissions((current) => new Map(current).set(id, result));
      return result;
    }, recheck: async (id: string) => {
      const result = await doubles.recheck(id);
      setSubmissions((current) => new Map(current).set(id, result));
      return result;
    }, retry: vi.fn(), release: (id: string) => {
      setSubmissions((current) => {
        const next = new Map(current);
        next.delete(id);
        return next;
      });
      return true;
    } };
  },
}));
afterEach(() => { cleanup(); vi.clearAllMocks(); });
const waitFor = (check: () => void) => vi.waitFor(check, { timeout: 2000 });
const existingOperationSkipReason = /既存の操作.*送信しませんでした/;

function fixture(unfinishedLane: Goal['lane'] = 'work') {
  const goals: Goal[] = ['A', 'B', 'C', 'Unselected'].map((title, index) => ({
    id: `opaque-${index}`, goalId: 'same-id', repository: `repo-${index}`, repositoryId: `repo-${index}`,
    managerId: 'manager', title, objective: title, lane: index === 1 ? unfinishedLane : 'done',
    executionStatus: index === 1 ? 'paused' : 'active', deletionVersion: `v-${index}`,
  }));
  let deletion!: ReturnType<typeof useGoalDeletion>;
  function Probe({ items, inventoryAvailable }: { items: Goal[]; inventoryAvailable: boolean }) {
    deletion = useGoalDeletion(true, vi.fn(), items, inventoryAvailable);
    return <Text>{deletion.selected.size}:{deletion.confirmation?.length ?? 0}:{deletion.working ? 'working' : 'idle'}:{inventoryAvailable ? 'available' : 'unavailable'}</Text>;
  }
  const app = render(createElement(Probe, { items: goals, inventoryAvailable: true }));
  return { goals, app, deletion: () => deletion,
    update: (items: Goal[], inventoryAvailable = true) => app.rerender(createElement(Probe, { items, inventoryAvailable })) };
}

it.each(['work', 'merge'] as const)('selects a %s target with distinct repository targets, deselects and cancels without submitting', async (lane) => {
  const f = fixture(lane);
  for (const goal of f.goals.slice(0, 3)) f.deletion().toggle(goal);
  await waitFor(() => expect(f.deletion().selected.size).toBe(3));
  f.deletion().toggle(f.goals[1]!);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([f.goals[0], f.goals[2]]));
  const markup = renderToStaticMarkup(<GoalDeletionBatchConfirmation deletion={f.deletion()} />);
  expect(markup).toContain('repo-0'); expect(markup).toContain('repo-2'); expect(markup).toContain('same-id');
  expect(markup).not.toContain('repo-1');
  expect(renderToStaticMarkup(<GoalDeletionCheckbox goal={f.goals[0]!} deletion={f.deletion()} />)).toContain('checked');
  expect(renderToStaticMarkup(<GoalDeletionCheckbox goal={f.goals[1]!} deletion={f.deletion()} />)).toContain('checkbox');
  f.deletion().cancelConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toBeNull());
  f.deletion().toggle(f.goals[1]!);
  await waitFor(() => expect(f.deletion().selected.size).toBe(3));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual(f.goals.slice(0, 3)));
  f.deletion().cancelConfirmation();
  expect(doubles.calls).not.toHaveBeenCalled();
});

it('continues after a failed deletion, reports its reason and removes only successful targets', async () => {
  const f = fixture();
  const reason = 'Only a completed or aborted goal can be deleted';
  doubles.submit.mockImplementation(async (id) => ({ phase: id === 'opaque-1' ? 'failed' : 'completed', message: id === 'opaque-1' ? reason : 'Deleted' }));
  for (const goal of f.goals.slice(0, 3)) f.deletion().toggle(goal);
  await waitFor(() => expect(f.deletion().selected.size).toBe(3));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().canConfirm).toBe(true));
  f.deletion().approve(); f.deletion().approve();
  await waitFor(() => { expect(doubles.calls).toHaveBeenCalledTimes(3); expect(f.deletion().working).toBe(false); });
  expect(doubles.calls.mock.calls).toEqual(f.goals.slice(0, 3).map((goal) => [goal.id, {
    kind: 'delete-goal', goal: goal.id, confirmation: goal.deletionVersion,
  }]));
  expect([...f.deletion().deleted]).toEqual(['opaque-0', 'opaque-2']);
  expect(f.deletion().failures).toEqual([{ goal: f.goals[1], message: reason }]);
  const markup = renderToStaticMarkup(<GoalDeletionBatchActions deletion={f.deletion()} />);
  expect(markup).toContain(reason); expect(markup).toContain('repo-1');
});

it.each(['version', 'owner'] as const)('rejects confirmation when the selected %s changes on the same dashboard', async (change) => {
  const f = fixture();
  f.deletion().toggle(f.goals[0]!);
  await waitFor(() => expect(f.deletion().selected.size).toBe(1));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().canConfirm).toBe(true));
  const changed = change === 'version' ? { deletionVersion: 'changed-version' } : { managerId: 'other-manager' };
  const updated = { ...f.goals[0]!, ...changed };
  f.update([updated, ...f.goals.slice(1)]);
  await waitFor(() => expect(f.deletion().canConfirm).toBe(false));
  expect(f.deletion().confirmation).toEqual([f.goals[0]]);
  await waitFor(() => expect([...f.deletion().selected.values()]).toEqual([updated]));
  f.deletion().cancelConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toBeNull());
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([updated]));
  expect(f.deletion().canConfirm).toBe(true);
  f.deletion().approve();
  await waitFor(() => expect(doubles.calls).toHaveBeenCalledExactlyOnceWith(updated.id,
    { kind: 'delete-goal', goal: updated.id, confirmation: updated.deletionVersion }));
});

it.each([false, true])('confirms and sends only remaining goals after a selected goal is deleted individually (remaining goal already selected=%s)', async (alreadySelected) => {
  const f = fixture('done');
  const first = f.goals[0]!, second = f.goals[1]!;
  let complete!: (result: Submission) => void;
  doubles.submit.mockResolvedValue({ phase: 'completed', message: 'Deleted' })
    .mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  f.deletion().toggle(first);
  if (alreadySelected) f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(alreadySelected ? 2 : 1));
  f.deletion().controls(first.id).delete(first, first.deletionVersion!);
  await waitFor(() => expect(doubles.calls).toHaveBeenCalledOnce());
  expect(f.deletion().selected.has(first.id)).toBe(true);
  complete({ phase: 'completed', message: 'Deleted' });
  await waitFor(() => {
    expect(f.deletion().deleted.has(first.id)).toBe(true);
    expect([...f.deletion().selected.keys()]).toEqual(alreadySelected ? [second.id] : []);
  });
  f.update(f.goals.slice(1));
  if (!alreadySelected) f.deletion().toggle(second);
  await waitFor(() => expect([...f.deletion().selected.values()]).toEqual([second]));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([second]));
  const markup = renderToStaticMarkup(<GoalDeletionBatchConfirmation deletion={f.deletion()} />);
  expect(markup).toContain(second.repository);
  expect(markup).not.toContain(first.repository);
  expect(f.deletion().canConfirm).toBe(true);
  f.deletion().approve();
  await waitFor(() => { expect(doubles.calls).toHaveBeenCalledTimes(2); expect(f.deletion().working).toBe(false); });
  expect(doubles.calls.mock.calls).toEqual([first, second].map((goal) => [goal.id,
    { kind: 'delete-goal', goal: goal.id, confirmation: goal.deletionVersion }]));
});

it.each(['failed', 'acceptance-unconfirmed'] as const)('keeps selections when an individual deletion is %s and the goal remains listed', async (phase) => {
  const f = fixture('done');
  const first = f.goals[0]!, second = f.goals[1]!;
  const result: Submission = phase === 'acceptance-unconfirmed'
    ? { phase, message: 'Acceptance unconfirmed', command: { kind: 'delete-goal', goal: first.id,
      confirmation: first.deletionVersion!, clientOperationId: '550e8400-e29b-41d4-a716-446655440000' } }
    : { phase, message: 'Deletion failed' };
  doubles.submit.mockResolvedValue(result);
  f.deletion().toggle(first); f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().controls(first.id).delete(first, first.deletionVersion!);
  await waitFor(() => expect(f.deletion().controls(first.id).message).toBe(result.message));
  expect(f.deletion().deleted.has(first.id)).toBe(false);
  expect([...f.deletion().selected.values()]).toEqual([first, second]);
  expect(f.deletion().canSelect(first)).toBe(true);
  f.deletion().toggle(first);
  await waitFor(() => expect([...f.deletion().selected.values()]).toEqual([second]));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([second]));
  f.deletion().cancelConfirmation();
  expect(doubles.calls).toHaveBeenCalledOnce();
});

it('reports a selected target that cannot be resubmitted and continues with later targets', async () => {
  const f = fixture('done');
  const first = f.goals[0]!;
  const second = f.goals[1]!;
  const unresolved: Submission = { phase: 'acceptance-unconfirmed', message: 'Acceptance is unconfirmed',
    command: { kind: 'delete-goal', goal: first.id, confirmation: first.deletionVersion!,
      clientOperationId: '550e8400-e29b-41d4-a716-446655440099' } };
  doubles.submit.mockResolvedValueOnce(unresolved).mockResolvedValueOnce({ phase: 'completed', message: 'Deleted' });
  f.deletion().toggle(first);
  f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().controls(first.id).delete(first, first.deletionVersion!);
  await waitFor(() => expect(f.deletion().controls(first.id).message).toBe(unresolved.message));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().canConfirm).toBe(true));
  f.deletion().approve();
  await waitFor(() => {
    expect(f.deletion().working).toBe(false);
    expect(f.deletion().failures).toEqual([{ goal: first, message: unresolved.message }]);
  });
  expect(doubles.calls).toHaveBeenCalledTimes(2);
  expect(f.deletion().deleted.has(second.id)).toBe(true);
});

it('reports why a sending target was skipped after its acceptance wait is released', async () => {
  const f = fixture('done');
  const first = f.goals[0]!;
  const second = f.goals[1]!;
  const unresolved: Submission = { phase: 'acceptance-unconfirmed', message: '送信の受付を確認できませんでした。',
    command: { kind: 'delete-goal', goal: first.id, confirmation: first.deletionVersion!,
      clientOperationId: '550e8400-e29b-41d4-a716-446655440099' } };
  let finishIndividual!: (result: Submission) => void;
  doubles.submit.mockImplementationOnce(() => new Promise((resolve) => { finishIndividual = resolve; }))
    .mockResolvedValueOnce({ phase: 'completed', message: 'Deleted' });

  f.deletion().toggle(first);
  f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().controls(first.id).delete(first, first.deletionVersion!);
  await waitFor(() => expect(f.deletion().controls(first.id).message).toBe('送信中'));

  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([first, second]));
  f.deletion().approve();
  await waitFor(() => {
    expect(f.deletion().working).toBe(false);
    expect(f.deletion().deleted.has(second.id)).toBe(true);
    expect(f.deletion().failures).toEqual([{ goal: first, message: '送信中' }]);
  });
  expect(doubles.calls.mock.calls).toEqual([first, second].map((goal) => [goal.id,
    { kind: 'delete-goal', goal: goal.id, confirmation: goal.deletionVersion }]));

  finishIndividual(unresolved);
  await waitFor(() => expect(f.deletion().failures).toEqual([{ goal: first, message: unresolved.message }]));
  f.deletion().controls(first.id).release?.();
  await waitFor(() => expect(f.deletion().controls(first.id).message).toBeUndefined());

  const result = f.deletion();
  const markup = renderToStaticMarkup(<GoalDeletionBatchActions deletion={result} />);
  expect(markup).toContain(first.repository);
  expect(markup).toContain('1件のゴールを削除しました。');
  expect(markup).toMatch(existingOperationSkipReason);
  expect(result.failures).toEqual([{ goal: first, message: expect.stringMatching(existingOperationSkipReason) }]);
  expect(result.failures[0]!.message).not.toContain('送信中');
  expect(result.failures[0]!.message).not.toContain(unresolved.message);
  expect(doubles.calls).toHaveBeenCalledTimes(2);
});

it('keeps the batch reason for an unsubmitted target after its confirmation is released', async () => {
  const f = fixture('done');
  const first = f.goals[0]!;
  const second = f.goals[1]!;
  const unresolved: Submission = { phase: 'acceptance-unconfirmed', message: 'Acceptance is unconfirmed',
    command: { kind: 'delete-goal', goal: second.id, confirmation: second.deletionVersion!,
      clientOperationId: '550e8400-e29b-41d4-a716-446655440099' } };
  let finishFirst!: (result: Submission) => void;
  doubles.submit.mockImplementation(async (id) => id === second.id
    ? unresolved
    : new Promise((resolve) => { finishFirst = resolve; }));

  f.deletion().toggle(first);
  f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().controls(second.id).delete(second, second.deletionVersion!);
  await waitFor(() => expect(f.deletion().controls(second.id).message).toBe(unresolved.message));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().canConfirm).toBe(true));
  f.deletion().approve();
  await waitFor(() => expect(doubles.calls).toHaveBeenCalledTimes(2));

  f.deletion().controls(second.id).release?.();
  await waitFor(() => expect(f.deletion().controls(second.id).message).toBeUndefined());
  finishFirst({ phase: 'completed', message: 'Deleted' });

  await waitFor(() => {
    expect(f.deletion().working).toBe(false);
    expect(f.deletion().failures).toEqual([{ goal: second, message: expect.stringMatching(existingOperationSkipReason) }]);
  });
  expect(doubles.calls).toHaveBeenCalledTimes(2);
  expect(f.deletion().deleted.has(first.id)).toBe(true);
  expect(f.deletion().deleted.has(second.id)).toBe(false);
  const markup = renderToStaticMarkup(<GoalDeletionBatchActions deletion={f.deletion()} />);
  expect(markup).toMatch(existingOperationSkipReason);
  expect(markup).toContain(second.repository);
});

it.each([
  { phase: 'completed', message: 'Deleted' },
  { phase: 'failed', message: 'Deletion failed after recheck' },
] as const)('updates the batch result after rechecking an unconfirmed individual deletion (%s)', async (result) => {
  const f = fixture('done');
  const first = f.goals[0]!;
  const second = f.goals[1]!;
  const unresolved: Submission = { phase: 'acceptance-unconfirmed', message: 'Acceptance is unconfirmed',
    command: { kind: 'delete-goal', goal: first.id, confirmation: first.deletionVersion!,
      clientOperationId: '550e8400-e29b-41d4-a716-446655440099' } };
  doubles.submit.mockResolvedValueOnce(unresolved).mockResolvedValueOnce({ phase: 'completed', message: 'Deleted' });
  f.deletion().toggle(first);
  f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().controls(first.id).delete(first, first.deletionVersion!);
  await waitFor(() => expect(f.deletion().controls(first.id).message).toBe(unresolved.message));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().canConfirm).toBe(true));
  f.deletion().approve();
  await waitFor(() => {
    expect(f.deletion().working).toBe(false);
    expect(f.deletion().failures).toEqual([{ goal: first, message: unresolved.message }]);
  });
  expect(f.deletion().deleted.has(second.id)).toBe(true);

  doubles.recheck.mockResolvedValue(result);
  await f.deletion().controls(first.id).recheck?.();
  await waitFor(() => {
    if (result.phase === 'completed') {
      expect(f.deletion().failures).toEqual([]);
      expect(f.deletion().deleted.has(first.id)).toBe(true);
    } else {
      expect(f.deletion().failures).toEqual([{ goal: first, message: result.message }]);
    }
  });
});

it.each([true, false])('removes absent selections only when the inventory is available (initially available=%s)', async (inventoryAvailable) => {
  const f = fixture('done');
  const first = f.goals[0]!, second = f.goals[1]!;
  f.deletion().toggle(first); f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.update(f.goals.slice(1), inventoryAvailable);
  await waitFor(() => expect(f.app.lastFrame()).toContain(inventoryAvailable ? ':available' : ':unavailable'));
  if (!inventoryAvailable) {
    expect([...f.deletion().selected.values()]).toEqual([first, second]);
    f.update(f.goals.slice(1), true);
  }
  await waitFor(() => expect([...f.deletion().selected.values()]).toEqual([second]));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([second]));
  expect(f.deletion().canConfirm).toBe(true);
  f.deletion().cancelConfirmation();
  expect(doubles.calls).not.toHaveBeenCalled();
});

it('invalidates an open confirmation after a target disappears and requires confirmation of the remaining selection', async () => {
  const f = fixture('done');
  const first = f.goals[0]!, second = f.goals[1]!;
  doubles.submit.mockResolvedValue({ phase: 'completed', message: 'Deleted' });
  f.deletion().toggle(first); f.deletion().toggle(second);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([first, second]));
  f.update(f.goals.slice(1));
  await waitFor(() => expect([...f.deletion().selected.values()]).toEqual([second]));
  expect(f.deletion().confirmation).toEqual([first, second]);
  expect(f.deletion().canConfirm).toBe(false);
  f.deletion().approve();
  expect(doubles.calls).not.toHaveBeenCalled();
  f.deletion().cancelConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toBeNull());
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().confirmation).toEqual([second]));
  expect(f.deletion().canConfirm).toBe(true);
  f.deletion().approve();
  await waitFor(() => expect(doubles.calls).toHaveBeenCalledExactlyOnceWith(second.id,
    { kind: 'delete-goal', goal: second.id, confirmation: second.deletionVersion }));
});

it('stops unsent deletions when the dashboard unmounts', async () => {
  const f = fixture();
  let resolve!: (result: Submission) => void;
  doubles.submit.mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
  for (const goal of f.goals.slice(0, 2)) f.deletion().toggle(goal);
  await waitFor(() => expect(f.deletion().selected.size).toBe(2));
  f.deletion().openConfirmation();
  await waitFor(() => expect(f.deletion().canConfirm).toBe(true));
  f.deletion().approve();
  await waitFor(() => expect(doubles.calls).toHaveBeenCalledOnce());
  f.app.unmount();
  resolve({ phase: 'completed', message: 'Deleted' });
  await new Promise<void>((done) => queueMicrotask(done));
  expect(doubles.calls).toHaveBeenCalledOnce();
});
