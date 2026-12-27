import { describe, expect, it } from 'vitest';
import { hasFailedGoalWork, isGoalAwaitingHumanMerge, isGoalFinished, isGoalPatrolCandidate } from '../infra/goals/activity.js';
import type { TaskRecord } from '../infra/task/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';

const goal = { ...goalRecord(), status: 'awaiting_merge' as const };
type Task = Pick<TaskRecord, 'goal_id' | 'merge_task' | 'status'>;

describe('goal activity', () => {
  it.each(['pending', 'running'] as const)('patrols awaiting_merge with a linked %s merge task', (status) => {
    const tasks: Task[] = [{ goal_id: goal.id, merge_task: true, status }];
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(false);
    expect(isGoalPatrolCandidate(goal, tasks)).toBe(true);
  });

  it.each(['failed', 'exceeded', 'pr_failed'] as const)('patrols awaiting_merge when the latest merge task is %s', (status) => {
    const tasks: Task[] = [{ goal_id: goal.id, merge_task: true, status }];
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(false);
    expect(isGoalPatrolCandidate(goal, tasks)).toBe(true);
  });

  it('waits for a human when the merge task is completed', () => {
    const tasks: Task[] = [{ goal_id: goal.id, merge_task: true, status: 'completed' }];
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(true);
    expect(isGoalPatrolCandidate(goal, tasks)).toBe(false);
  });

  it.each([
    { statuses: ['failed', 'pending'], awaiting: false, failed: false },
    { statuses: ['failed', 'running'], awaiting: false, failed: false },
    { statuses: ['failed', 'completed'], awaiting: true, failed: false },
    { statuses: ['exceeded', 'completed'], awaiting: true, failed: false },
    { statuses: ['pr_failed', 'completed'], awaiting: true, failed: false },
    { statuses: ['completed', 'failed'], awaiting: false, failed: true },
    { statuses: ['pending', 'completed'], awaiting: false, failed: false },
    { statuses: ['running', 'completed'], awaiting: false, failed: false },
  ] as const)('classifies merge attempts in tasks.yaml order: $statuses', ({ statuses, awaiting, failed }) => {
    const tasks = statuses.map((status, index) => ({
      goal_id: goal.id,
      merge_task: true,
      status,
      completed_at: status === 'pending' || status === 'running'
        ? null
        : new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(awaiting);
    expect(isGoalPatrolCandidate(goal, tasks)).toBe(!awaiting);
    expect(hasFailedGoalWork(goal, tasks)).toBe(failed);
  });

  it('shows a retry failure recorded at the original task position after a later task succeeded', () => {
    const tasks = [
      {
        goal_id: goal.id,
        merge_task: true,
        status: 'failed',
        created_at: '2026-01-01T00:00:00.000Z',
        started_at: '2026-01-01T00:03:00.000Z',
        completed_at: '2026-01-01T00:04:00.000Z',
      },
      {
        goal_id: goal.id,
        merge_task: true,
        status: 'completed',
        created_at: '2026-01-01T00:01:00.000Z',
        started_at: '2026-01-01T00:01:00.000Z',
        completed_at: '2026-01-01T00:02:00.000Z',
      },
    ] as const;
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(true);
    expect(isGoalPatrolCandidate(goal, tasks)).toBe(false);
    expect(hasFailedGoalWork(goal, tasks)).toBe(true);
  });

  it('ignores a failed merge task belonging to another goal', () => {
    expect(hasFailedGoalWork(goal, [
      { goal_id: 'another-goal', merge_task: true, status: 'failed', completed_at: '2026-01-01T00:02:00.000Z' },
    ])).toBe(false);
  });

  it('does not clear a failure when only another goal succeeded', () => {
    expect(hasFailedGoalWork(goal, [
      { goal_id: goal.id, merge_task: true, status: 'failed', completed_at: '2026-01-01T00:00:00.000Z' },
      { goal_id: 'another-goal', merge_task: true, status: 'completed', completed_at: '2026-01-01T00:01:00.000Z' },
    ])).toBe(true);
  });

  it('keeps the failure indicator for non-merge work after a successful merge task', () => {
    const tasks = [
      { goal_id: goal.id, merge_task: true, status: 'failed', completed_at: '2026-01-01T00:00:00.000Z' },
      { goal_id: goal.id, merge_task: true, status: 'completed', completed_at: '2026-01-01T00:01:00.000Z' },
      { goal_id: goal.id, status: 'failed', completed_at: '2026-01-01T00:00:00.000Z' },
    ] as const;
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(true);
    expect(isGoalPatrolCandidate(goal, tasks)).toBe(false);
    expect(hasFailedGoalWork(goal, tasks)).toBe(true);
  });

  it.each<{ tasks: Task[] }>([
    { tasks: [] },
    { tasks: [{ goal_id: 'another-goal', merge_task: true, status: 'running' }] },
    { tasks: [{ merge_task: true, status: 'pending' }] },
    { tasks: [{ goal_id: goal.id, status: 'running' }] },
    { tasks: [{ goal_id: goal.id, merge_task: false, status: 'pending' }] },
  ])('requires both the goal link and the merge marker ($tasks)', ({ tasks }) => {
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(true);
    expect(isGoalPatrolCandidate(goal, tasks)).toBe(false);
  });

  it('keeps patrolling while any linked merge task is active', () => {
    expect(isGoalPatrolCandidate(goal, [
      { goal_id: goal.id, merge_task: true, status: 'completed' },
      { goal_id: goal.id, merge_task: true, status: 'pending' },
    ])).toBe(true);
  });

  it.each(['paused', 'aborted'] as const)('excludes a %s goal even with running merge work', (executionStatus) => {
    const tasks: Task[] = [{ goal_id: goal.id, merge_task: true, status: 'running' }];
    expect(isGoalPatrolCandidate({ ...goal, executionStatus }, tasks)).toBe(false);
    expect(isGoalAwaitingHumanMerge(goal, tasks)).toBe(false);
  });

  it.each([
    { status: 'completed', executionStatus: 'active', finished: true },
    { status: 'completed', executionStatus: 'paused', finished: true },
    { status: 'created', executionStatus: 'aborted', finished: true },
    { status: 'awaiting_merge', executionStatus: 'aborted', finished: true },
    { status: 'created', executionStatus: 'active', finished: false },
    { status: 'created', executionStatus: 'paused', finished: false },
    { status: 'awaiting_merge', executionStatus: 'active', finished: false },
  ] as const)('treats $status/$executionStatus as finished: $finished', ({ status, executionStatus, finished }) => {
    expect(isGoalFinished({ status, executionStatus })).toBe(finished);
  });

  it('patrols ordinary active goals and excludes completed goals', () => {
    expect(isGoalPatrolCandidate(goalRecord(), [])).toBe(true);
    expect(isGoalAwaitingHumanMerge(goalRecord(), [])).toBe(false);
    expect(isGoalPatrolCandidate({ ...goal, status: 'completed' }, [
      { goal_id: goal.id, merge_task: true, status: 'running' },
    ])).toBe(false);
  });
});
