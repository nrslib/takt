import { createRef, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { BoardProposal, Goal, Inventory } from '../features/web-ui/director-api.js';

vi.mock('../../web-ui/src/shared/markdown-view.js', () => ({ markdownPreview: (value: string) => value }));

type Deletion = { available: false } | {
  available: true;
  selected: ReadonlyMap<string, Goal>;
  canSelect: () => boolean;
  working: false;
  failures: readonly [];
  completedCount: 0;
};

type FocusTarget = {
  dataset: { focusKey: string };
  ownerDocument: { activeElement: object | null };
  matches: (selector: string) => boolean;
  focus: () => void;
};

// Keep browser-specific types out of the Node test project.
const focusModule = '../../web-ui/src/shared/list-focus.ts';
const { focusListItem } = await import(focusModule) as {
  focusListItem(list: { querySelectorAll: (selector: string) => FocusTarget[] }, key: string): boolean;
};
const boardModule = '../../web-ui/src/features/progress-board/progress-board.tsx';
const { ProgressBoard } = await import(boardModule) as {
  ProgressBoard(props: {
    inventory: Inventory;
    proposals: readonly BoardProposal[];
    readStatus: 'current' | 'unavailable';
    visible: boolean;
    selectedGoal: undefined;
    onGoal: () => void;
    onProposal: () => void;
    onRun: () => void;
    canAnswerGoal: (goalId: string) => boolean;
    onAnswerGoal: () => void;
    boardRef: ReturnType<typeof createRef<null>>;
    headingRef: ReturnType<typeof createRef<null>>;
    rowsRef: ReturnType<typeof createRef<null>>;
    goalDeletion: Deletion;
  }): ReactNode;
};

function goal(title: string, fields: Partial<Goal> = {}): Goal {
  return {
    id: title, goalId: title, managerId: 'manager', repository: 'sample', repositoryId: 'repository',
    title, objective: title, lane: 'work', executionStatus: 'active', ...fields,
  };
}

function renderBoard(goals: readonly Goal[], readStatus: 'current' | 'unavailable' = 'current', goalDeletion: Deletion = { available: false }) {
  return renderToStaticMarkup(<ProgressBoard
    inventory={{
      goals, managers: [{ id: 'manager', name: 'Example', repositories: [{ id: 'repository', name: 'sample' }] }],
      inquiries: [], running: false, incomplete: false,
    }}
    proposals={[{ proposalId: 'proposal', revision: 1, managerId: 'manager', repositoryId: 'repository',
      repository: 'sample', title: 'Request approval' }]}
    selectedGoal={undefined} readStatus={readStatus} visible
    onGoal={vi.fn()} onProposal={vi.fn()} onRun={vi.fn()} canAnswerGoal={(id) => id === 'Implement export'} onAnswerGoal={vi.fn()}
    boardRef={createRef<null>()} headingRef={createRef<null>()} rowsRef={createRef<null>()} goalDeletion={goalDeletion}
  />);
}

function lanes(board: string) {
  return new Map(Array.from(board.matchAll(/<section[^>]+ aria-label="([^"]+)">(<h3[\s\S]*?)<\/section>/gu),
    ([, title, contents]) => [title, contents]));
}

it('places Board cards in six lanes and keeps waiting and unknown cards visible', () => {
  const board = renderBoard([
    goal('Start pipeline', { activity: { status: 'queued', tasks: [{ id: 'queued', name: 'Prepare inputs' }] } }),
    goal('Await worker', { activity: { status: 'waiting' }, executionStatus: 'paused', attentionReasons: ['paused', 'failed'] }),
    goal('Refresh needed', { activity: { status: 'unavailable' } }),
    goal('Implement export', { activity: { status: 'running', tasks: [{ id: 'run', name: 'Export task', currentStep: 'write-csv' }] },
      attentionReasons: ['answer'] }),
    goal('Publish changes', { activity: { status: 'finishing', tasks: [{ id: 'finish', name: 'Ship changes', currentStep: 'push-branch' }] } }),
    goal('Ready for merge', { lane: 'merge', preparedPrNumber: 42 }),
    goal('Released export', { lane: 'done' }),
  ]);
  const byLane = lanes(board);

  expect([...byLane.keys()]).toEqual(['Proposals', 'Queued', 'Running', 'Finishing', 'Awaiting merge', 'Done']);
  expect(byLane.get('Proposals')).toContain('Request approval');
  expect(byLane.get('Queued')).toContain('Start pipeline');
  expect(byLane.get('Queued')).toContain('Await worker');
  expect(byLane.get('Queued')).toContain('Waiting');
  expect(byLane.get('Queued')).toContain('Refresh needed');
  expect(byLane.get('Queued')).toContain('Status unavailable');
  expect(byLane.get('Queued')).toContain('aria-label="Paused"');
  expect(byLane.get('Queued')).toContain('aria-label="Task failed"');
  expect(byLane.get('Running')).toContain('Implement export');
  expect(byLane.get('Running')).toContain('write-csv');
  expect(byLane.get('Running')).toContain('回答待ち');
  expect(byLane.get('Finishing')).toContain('Publish changes');
  expect(byLane.get('Finishing')).toContain('push-branch');
  expect(byLane.get('Awaiting merge')).toContain('Ready for merge');
  expect(byLane.get('Awaiting merge')).toContain('PR #42');
  expect(byLane.get('Done')).toContain('Released export');
});

it('moves a retained card out of Running when its Board activity becomes unavailable', () => {
  const saved = goal('Refresh needed', {
    activity: { status: 'running', tasks: [{ id: 'run', name: 'Export task', currentStep: 'write-csv' }] },
  });

  const board = renderBoard([saved], 'unavailable');
  const byLane = lanes(board);

  expect(byLane.get('Queued')).toContain('Refresh needed');
  expect(byLane.get('Queued')).toContain('Status unavailable');
  expect(byLane.get('Queued')).not.toContain('write-csv');
  expect(byLane.get('Running')).not.toContain('Refresh needed');
});

function focusFixture(tag: 'button' | 'input', key: string, disabled: boolean) {
  const document: FocusTarget['ownerDocument'] = { activeElement: null };
  const target: FocusTarget = {
    dataset: { focusKey: key },
    ownerDocument: document,
    matches: (selector) => selector === ':disabled' && disabled,
    focus() { if (!disabled) document.activeElement = this; },
  };
  return {
    document, target,
    list: {
      querySelectorAll: (selector: string) => selector === '[data-focus-key]' || selector.includes(`${tag}[data-focus-key]`) ? [target] : [],
    },
  };
}

it.each([
  { action: 'answer', tag: 'button', pattern: /<button\b[^>]*data-focus-key="([^"]+)"[^>]*>回答待ち<\/button>/u },
  { action: 'delete', tag: 'input', pattern: /<input\b[^>]*data-focus-key="([^"]+)"[^>]*>/u },
] as const)('keeps the $action control target when its goal moves into Running', ({ action, tag, pattern }) => {
  const match = (lane: string | undefined) => lane?.match(pattern)?.[1];
  const queued = goal('Implement export', { deletionVersion: 'deletion-version', activity: { status: 'waiting' } });
  const running: Goal = { ...queued, activity: { status: 'running', tasks: [{ id: 'running', name: 'Write output' }] } };
  const deletion: Deletion = { available: true, selected: new Map(), canSelect: () => true, working: false, failures: [], completedCount: 0 };

  const original = match(lanes(renderBoard([queued], 'current', deletion)).get('Queued'));
  const replacement = match(lanes(renderBoard([running], 'current', deletion)).get('Running'));

  expect(original, `${action} control in Queued`).toBeDefined();
  expect(replacement).toBe(original);
  const { document, target, list } = focusFixture(tag, replacement!, false);
  expect(focusListItem(list, original!)).toBe(true);
  expect(document.activeElement).toBe(target);
});

it('reports an unavailable destination when the replacement control is disabled', () => {
  const { list, document } = focusFixture('input', 'disabled-action', true);

  expect(focusListItem(list, 'disabled-action')).toBe(false);
  expect(document.activeElement).toBeNull();
});
