import { expect, it } from 'vitest';
import { assertGoalRevisionAllowed, goalAgreement, goalAgreementChanges, reviseGoalDefinition, type GoalRevisionInput } from '../infra/goals/revision.js';
import { GoalSchema, type Goal } from '../infra/goals/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { conversationId } from '../infra/conversations/identity.js';

const original: Goal = { ...goalRecord(), specifications: { gherkin: 'Feature: Previous' } };
function input(goal: Goal = original): GoalRevisionInput {
  return { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', proposalRevision: 1,
    directorConversationId: conversationId({ kind: 'daemon' }), managerId: conversationId({ kind: 'repository', repositoryDirectory: '/app' }), approvedAt: '2026-12-09T00:00:00.000Z',
    goalRevision: { goalId: goal.id, baseVersion: goal.acceptanceCriteriaVersion, previous: goalAgreement(goal), reason: 'Changed scope' },
    agreement: { objective: 'Revised objective', outOfScope: ['Excluded'], acceptanceCriteria: ['New criterion'], constraints: ['New constraint'] } };
}

it('extracts a detached agreement without goal identity, state or branch settings', () => {
  const extracted = goalAgreement(original);
  expect(extracted).toEqual({ objective: original.objective, outOfScope: original.outOfScope,
    acceptanceCriteria: original.acceptanceCriteria, constraints: original.constraints, specifications: original.specifications });
  extracted.acceptanceCriteria.push('local edit');
  expect(original.acceptanceCriteria).not.toContain('local edit');
});

it('records the compatibility decision in the revised agreement and exposes the change independently', () => {
  const previous = { ...original, compatibility: 'Accept --path' };
  const request = input(previous);
  const agreement = { ...goalAgreement(previous), compatibility: 'Reject --path' };
  const saved = reviseGoalDefinition(previous, { ...request, agreement });
  expect(goalAgreement(saved)).toEqual(agreement);
  expect(goalAgreementChanges(request.goalRevision.previous, goalAgreement(saved))).toEqual([
    { path: 'compatibility', previous: '"Accept --path"', proposed: '"Reject --path"', truncated: false },
  ]);
});

it('compares changed fields and specification removal without reporting unchanged fields', () => {
  expect(goalAgreementChanges(goalAgreement(original), input().agreement)).toEqual(expect.arrayContaining([
    { path: 'objective', previous: JSON.stringify(original.objective), proposed: JSON.stringify(input().agreement.objective), truncated: false },
    { path: 'specifications.gherkin', previous: JSON.stringify(original.specifications!.gherkin), proposed: '(absent)', truncated: false },
  ]));
  expect(goalAgreementChanges(goalAgreement(original), goalAgreement(original))).toEqual([]);
});

it.each(['objective', 'outOfScope', 'acceptanceCriteria', 'constraints'] as const)('compares %s independently with its before and after values', path => {
  const previous = goalAgreement(original);
  const value = path === 'objective' ? 'New objective' : ['New value'];
  const proposed = { ...previous, [path]: value };
  expect(goalAgreementChanges(previous, proposed)).toEqual([
    { path, previous: JSON.stringify(previous[path]), proposed: JSON.stringify(value), truncated: false },
  ]);
  expect(goalAgreementChanges(previous, { ...proposed, [path]: previous[path] })).toEqual([]);
});

it.each(['gherkin', 'quint', 'alloy'] as const)('compares %s addition, change, removal and equal contents', notation => {
  const base = { ...goalAgreement(original), specifications: undefined };
  const previous = { ...base, specifications: { [notation]: 'Old specification' } };
  const proposed = { ...base, specifications: { [notation]: 'New specification' } };
  const path = `specifications.${notation}`;
  expect(goalAgreementChanges(base, proposed)).toEqual([
    { path, previous: '(absent)', proposed: JSON.stringify('New specification'), truncated: false },
  ]);
  expect(goalAgreementChanges(previous, proposed)).toEqual([
    { path, previous: JSON.stringify('Old specification'), proposed: JSON.stringify('New specification'), truncated: false },
  ]);
  expect(goalAgreementChanges(previous, base)).toEqual([
    { path, previous: JSON.stringify('Old specification'), proposed: '(absent)', truncated: false },
  ]);
  expect(goalAgreementChanges(previous, structuredClone(previous))).toEqual([]);
});

it.each(['created', 'awaiting_merge'] as const)('revises a %s goal once while retaining its identity and old agreement', (status) => {
  const goal = { ...original, status, pullRequest: { number: 42, url: 'https://example.invalid/pull/42' } };
  const before = structuredClone(goal);
  const approved = input(goal);
  const saved = reviseGoalDefinition(goal, approved);
  expect(saved).toMatchObject({ ...approved.agreement, status: 'created', id: goal.id, branch: goal.branch,
    startBranch: goal.startBranch, integrationBranch: goal.integrationBranch, workLog: goal.workLog,
    pullRequest: goal.pullRequest, acceptanceCriteriaVersion: 2, definitionHistory: [{ previous: goalAgreement(goal),
      agreement: approved.agreement, previousVersion: 1, version: 2, approvedAt: approved.approvedAt,
      reason: approved.goalRevision.reason, notificationPending: true }] });
  expect(saved.specifications).toBeUndefined();
  expect(goal).toEqual(before);
  expect(GoalSchema.safeParse(saved).success).toBe(true);
  expect(reviseGoalDefinition(saved, { ...approved, approvedAt: '2026-12-10T00:00:00.000Z' })).toBe(saved);
});

it('preserves a paused goal and all historical agreements across successive revisions', () => {
  const goal: Goal = { ...original, executionStatus: 'paused' };
  const first = reviseGoalDefinition(goal, input(goal));
  const next = input(first);
  next.proposalId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  next.agreement.objective = 'Third agreement';
  const saved = reviseGoalDefinition(first, next);
  expect(saved.executionStatus).toBe('paused');
  expect(saved.acceptanceCriteriaVersion).toBe(3);
  expect(saved.definitionHistory?.map(entry => entry.previous.objective)).toEqual([goal.objective, first.objective]);
});

it.each([
  { status: 'completed' as const }, { executionStatus: 'aborted' as const },
])('rejects a terminal goal without altering its agreement: %j', (state) => {
  const goal = { ...original, ...state };
  expect(() => assertGoalRevisionAllowed(goal)).toThrow(/Completed|Aborted/);
  expect(() => reviseGoalDefinition(goal, input(goal))).toThrow(/Completed|Aborted/);
  expect(goal.acceptanceCriteriaVersion).toBe(1);
});

it('rejects stale versions, inconsistent snapshots, another goal and conflicting approval reuse', () => {
  const approved = input();
  expect(() => reviseGoalDefinition({ ...original, acceptanceCriteriaVersion: 2 }, approved)).toThrow('version has changed');
  expect(() => reviseGoalDefinition({ ...original, objective: 'Different saved agreement' }, approved)).toThrow('differs');
  expect(() => reviseGoalDefinition({ ...original, id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, approved)).toThrow('target');
  const saved = reviseGoalDefinition(original, approved);
  expect(() => reviseGoalDefinition(saved, { ...approved, agreement: { ...approved.agreement, objective: 'Injected' } })).toThrow('conflicting');
  expect(saved.acceptanceCriteriaVersion).toBe(2);
});
