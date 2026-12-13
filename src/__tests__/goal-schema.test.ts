import { describe, expect, it } from 'vitest';
import { GoalCreateInputSchema, GoalQuestionSchema, GoalSchema, GoalSummaryInputSchema, GoalSummarySchema, StandaloneInquirySchema } from '../infra/goals/schema.js';
import { goalInput, goalRecord } from './helpers/goal-fixtures.js';
import { isGoalPaused, transitionGoalExecution } from '../infra/goals/state.js';

it('accepts a persisted replay trace only through the internal goal summary schema', () => {
  const summary = { ...goalInput(), specifications: { quint: 'module Model {}', quintTrace: '{}' } };
  expect(GoalSummarySchema.parse(summary).specifications).toEqual(summary.specifications);
  expect(GoalSummaryInputSchema.safeParse(summary).success).toBe(false);
  expect(GoalCreateInputSchema.safeParse({ ...summary, id: goalRecord().id, cwd: '/repository' }).success).toBe(false);
});

describe('Public goal creation input', () => {
  const input = { ...goalInput(), cwd: '/project', id: goalRecord().id };
  it.each([undefined, 'manager'])('allows manager creation with origin %s', (creationOrigin) => {
    expect(GoalCreateInputSchema.parse({ ...input, creationOrigin }).creationOrigin).toBe('manager');
  });
  it.each([
    { creationOrigin: 'director' },
    ...[undefined, 'manager', 'director'].map((creationOrigin) => ({ creationOrigin,
      directorProposal: { conversationId: `director-${'a'.repeat(64)}`, revision: 4 } })),
  ])('rejects public director registration metadata %j', (metadata) => {
    expect(GoalCreateInputSchema.safeParse({ ...input, ...metadata }).success).toBe(false);
  });
});

describe('Goal saved record schema', () => {
  it('preserves the confirmed director proposal reference in a saved goal', () => {
    const directorProposal = { conversationId: `director-${'a'.repeat(64)}`, revision: 4 };
    const record = { ...goalRecord(), creationOrigin: 'director', directorProposal };
    expect(GoalSchema.parse(record)).toEqual(record);
  });

  it.each([
    { conversationId: `manager-${'a'.repeat(64)}`, revision: 4 },
    { conversationId: `director-${'a'.repeat(64)}`, revision: 0 },
    { conversationId: `director-${'a'.repeat(64)}` },
  ])('rejects an invalid confirmed director proposal reference %j', (directorProposal) => {
    expect(GoalSchema.safeParse({ ...goalRecord(), creationOrigin: 'director', directorProposal }).success).toBe(false);
  });

  it('discards retired PR retry state while continuing to reject unknown fields', () => {
    const goal = goalRecord();
    expect(GoalSchema.parse({ ...goal, pullRequestFailure: {
      id: '650e8400-e29b-41d4-a716-446655440001', goalSha: 'a'.repeat(40),
      recordedAt: '2026-11-03T00:00:00Z', error: 'push failed',
    } })).toEqual(goal);
    expect(GoalSchema.safeParse({ ...goal, unexpected: true }).success).toBe(false);
  });

  it('preserves the pull request number and URL in a saved goal', () => {
    const record = { ...goalRecord(), pullRequest: { number: 1950, url: 'https://github.com/example/project/pull/1950' } };
    expect(GoalSchema.parse(record)).toEqual(record);
  });

  it.each([
    { number: 0, url: 'https://github.com/example/project/pull/1950' },
    { number: -1, url: 'https://github.com/example/project/pull/1950' },
    { number: 1.5, url: 'https://github.com/example/project/pull/1950' },
    { number: Number.MAX_SAFE_INTEGER + 1, url: 'https://github.com/example/project/pull/1950' },
    { number: 1950 },
    { url: 'https://github.com/example/project/pull/1950' },
  ])('rejects incomplete or invalid saved pull request information: %j', (pullRequest) => {
    expect(GoalSchema.safeParse({ ...goalRecord(), pullRequest }).success).toBe(false);
  });

  it('preserves every required field', () => {
    const record = goalRecord();
    expect(GoalSchema.parse(record)).toEqual(record);
  });

  it.each([
    'id', 'objective', 'outOfScope', 'acceptanceCriteria', 'mode', 'status',
    'branch', 'startBranch', 'integrationBranch', 'constraints', 'workLog',
  ])('rejects a record missing %s', (field) => {
    const record: Record<string, unknown> = goalRecord();
    delete record[field];
    expect(GoalSchema.safeParse(record).success).toBe(false);
  });

  it.each([
    { id: '../outside' },
    { mode: 'github' },
    { objective: '   ' },
    { acceptanceCriteria: 'not an array' },
    { confirmation: { confirmedBy: 'reviewer' } },
    { confirmation: { confirmedAt: 'not a date', confirmedBy: 'reviewer' } },
    { confirmation: { confirmedAt: '2026-10-04T14:43:00.000Z', confirmedBy: '' } },
  ])('rejects invalid saved goal information %#', (invalid) => {
    expect(GoalSchema.safeParse({ ...goalRecord(), ...invalid }).success).toBe(false);
  });

  it('requires stored completion evidence for waiting and completed states', () => {
    const completion = {
      goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main',
      summary: 'criteria and evidence',
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
      instructions: ['git merge reviewed SHA'],
    };
    expect(GoalSchema.safeParse({ ...goalRecord(), status: 'awaiting_merge' }).success).toBe(false);
    expect(GoalSchema.safeParse({ ...goalRecord(), status: 'awaiting_merge', completion }).success).toBe(true);
    const { changeSummary: _changeSummary, ...withoutChanges } = completion;
    expect(GoalSchema.safeParse({ ...goalRecord(), status: 'awaiting_merge', completion: withoutChanges }).success).toBe(false);
    expect(GoalSchema.safeParse({ ...goalRecord(), status: 'completed', completion }).success).toBe(false);
    expect(GoalSchema.parse({ ...goalRecord(), status: 'completed', completion: { ...completion, targetSha: 'b'.repeat(40) } }).status).toBe('completed');
  });

  it.each(['approve', 'auto', 'branch', 'local'])('preserves the %s completion mode in a completed goal record', (mode) => {
    const record = { ...goalRecord(), status: 'completed', completion: {
      goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
      summary: 'criteria and evidence', instructions: [], mode,
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
    } };
    expect(GoalSchema.parse(record)).toEqual(record);
  });

  it('allows a branch completion without a change summary', () => {
    const record = { ...goalRecord(), status: 'completed', completion: {
      goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
      summary: 'criteria and evidence', instructions: [], mode: 'branch',
    } };
    expect(GoalSchema.parse(record)).toEqual(record);
  });

  it.each(['approve', 'auto', 'local'])('rejects a %s completion without a change summary', (mode) => {
    const record = { ...goalRecord(), status: 'completed', completion: {
      goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
      summary: 'criteria and evidence', instructions: [], mode,
    } };
    expect(GoalSchema.safeParse(record).success).toBe(false);
  });
});

describe('goal execution state and question participants', () => {
  it.each(['active', 'paused', 'aborted'] as const)('identifies paused execution for %s', (executionStatus) => {
    expect(isGoalPaused({ ...goalRecord(), executionStatus })).toBe(executionStatus === 'paused');
  });
  it('preserves awaiting merge evidence through pause and resume on the same goal', async () => {
    const completion = {
      goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'evidence',
      changeSummary: { filesChanged: 1, additions: 2, deletions: 0, files: [], truncated: false, totalsTruncated: false },
      instructions: ['git merge reviewed SHA'],
    };
    const waiting = { ...goalRecord(), status: 'awaiting_merge' as const, executionStatus: 'active' as const, completion };
    const paused = transitionGoalExecution(waiting, 'paused');
    expect(paused).toMatchObject({ id: waiting.id, status: 'awaiting_merge', executionStatus: 'paused', completion });
    const resumed = transitionGoalExecution(paused, 'active');
    expect(resumed).toEqual(waiting);
  });

  it('pauses and resumes the same active goal while preserving its progress', () => {
    const goal = goalRecord();
    const paused = transitionGoalExecution(goal, 'paused');
    expect(paused).toEqual({ ...goal, executionStatus: 'paused' });
    expect(transitionGoalExecution(paused, 'active')).toEqual(goal);
  });

  it.each(['active', 'paused'] as const)('rejects a repeated %s execution transition', (executionStatus) => {
    const goal = { ...goalRecord(), executionStatus };
    expect(() => transitionGoalExecution(goal, executionStatus)).toThrow(Error);
  });

  it.each([
    { executionStatus: 'active', target: 'paused' },
    { executionStatus: 'paused', target: 'active' },
  ] as const)('rejects changing a completed goal from $executionStatus to $target', ({ executionStatus, target }) => {
    const completed = GoalSchema.parse({
      ...goalRecord(), status: 'completed', executionStatus,
      completion: {
        goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
        summary: 'Completion evidence',
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
        instructions: ['git merge reviewed SHA'],
      },
    });
    expect(() => transitionGoalExecution(completed, target)).toThrow(Error);
  });

  it.each(['active', 'paused', 'aborted'] as const)('permits abort from %s and rejects subsequent pause and resume', async (executionStatus) => {
    const aborted = transitionGoalExecution({ ...goalRecord(), executionStatus }, 'aborted');
    expect(aborted).toMatchObject({ status: 'created', executionStatus: 'aborted' });
    expect(() => transitionGoalExecution(aborted, 'active')).toThrow(new Error('An aborted goal cannot resume'));
    expect(() => transitionGoalExecution(aborted, 'paused')).toThrow(new Error('An aborted goal cannot resume'));
  });

  it.each(['active', 'paused', 'aborted'] as const)('rejects abort of a completed %s goal except for an already aborted retry', (executionStatus) => {
    const completed = GoalSchema.parse({
      ...goalRecord(), status: 'completed', executionStatus,
      completion: {
        goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', targetSha: 'b'.repeat(40),
        summary: 'Completion evidence',
        changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
        instructions: ['git merge reviewed SHA'],
      },
    });
    const before = structuredClone(completed);
    if (executionStatus === 'aborted') {
      expect(transitionGoalExecution(completed, 'aborted')).toEqual(before);
      expect(() => transitionGoalExecution(completed, 'active')).toThrow(new Error('An aborted goal cannot resume'));
      expect(() => transitionGoalExecution(completed, 'paused')).toThrow(new Error('An aborted goal cannot resume'));
    } else expect(() => transitionGoalExecution(completed, 'aborted')).toThrow(new Error('A completed goal cannot be aborted'));
    expect(completed).toEqual(before);
  });

  it.each(['active', 'paused', 'aborted'])('represents %s execution independently of awaiting merge progress', (executionStatus) => {
    const completion = {
      goalBranch: goalRecord().branch, goalSha: 'a'.repeat(40), targetBranch: 'main', summary: 'evidence',
      changeSummary: { filesChanged: 0, additions: 0, deletions: 0, files: [], truncated: false, totalsTruncated: false },
      instructions: ['git merge reviewed SHA'],
    };
    const record = { ...goalRecord(), status: 'awaiting_merge', executionStatus, completion };
    expect(GoalSchema.parse(record)).toEqual(record);
  });

  it.each([0, -1, 1.5])('rejects invalid acceptance criteria version %s', (acceptanceCriteriaVersion) => {
    expect(GoalSchema.safeParse({ ...goalRecord(), acceptanceCriteriaVersion }).success).toBe(false);
  });

  it.each(['human', 'director'])('preserves the %s question recipient', (recipient) => {
    const question = { id: '650e8400-e29b-41d4-a716-446655440001', body: 'Which format?', questionType: 'routine', status: 'pending', recipient };
    expect(GoalQuestionSchema.parse(question)).toEqual({ ...question, kind: 'question' });
  });

  it.each(['tui', 'slack'])('preserves an answer from %s', (source) => {
    const question = { id: '650e8400-e29b-41d4-a716-446655440001', body: 'Which format?', questionType: 'routine', status: 'answered', recipient: 'human',
      answer: { source, answeredBy: 'human', text: 'JSON', answeredAt: '2026-10-08T00:00:00Z' } };
    expect(GoalQuestionSchema.parse(question)).toEqual({ ...question, kind: 'question' });
  });

  it.each([
    { creationOrigin: 'unknown' },
    { confirmation: { confirmedAt: '2026-10-08T00:00:00Z', confirmedBy: 'human' } },
    { decisions: [] },
    { events: [{ id: 'event', kind: 'delegation_completion', requestId: 'r', result: {}, evidenceRefs: [], processed: false }] },
    { questions: [{ id: '650e8400-e29b-41d4-a716-446655440001', body: 'question', recipient: 'unknown', status: 'pending' }] },
  ])('rejects removed or invalid goal fields %#', (fields) => {
    expect(GoalSchema.safeParse({ ...goalRecord(), ...fields }).success).toBe(false);
  });
});

describe('saved inquiry validation', () => {
  const question = {
    id: '650e8400-e29b-41d4-a716-446655440001',
    recipient: 'human', questionType: 'routine', body: '形式を選んでください', status: 'pending',
  };

  it('accepts director recipients only for goal questions and keeps standalone recipients human', () => {
    expect(GoalQuestionSchema.safeParse({ ...question, recipient: 'director' }).success).toBe(true);
    expect(StandaloneInquirySchema.safeParse({ ...question, recipient: 'director' }).success).toBe(false);
    expect(StandaloneInquirySchema.safeParse(question).success).toBe(true);
  });

  it('preserves routine as goal question type and body while omitting only the standalone type', () => {
    const record = { ...question, body: 'routine' };
    expect(GoalQuestionSchema.parse(record)).toEqual({ ...record, kind: 'question' });
    const { questionType: _questionType, ...standalone } = record;
    expect(StandaloneInquirySchema.parse(record)).toEqual({ ...standalone, kind: 'question' });
  });

  it.each(['question', 'operation_request'])('accepts %s without an operation target', (kind) => {
    expect(GoalQuestionSchema.parse({ ...question, kind })).toEqual({ ...question, kind });
  });

  it('rejects an unknown inquiry kind', () => {
    expect(GoalQuestionSchema.safeParse({ ...question, kind: 'unknown' }).success).toBe(false);
  });

  it('requires an operation target for approval', () => {
    expect(GoalQuestionSchema.safeParse({ ...question, kind: 'approval' }).success).toBe(false);
  });

  it.each([
    { status: 'answered' },
    { status: 'pending', answer: { text: 'CSV', source: 'tui', answeredAt: '2026-10-19T00:00:00Z' } },
    { status: 'withdrawn', answer: { text: 'CSV', source: 'tui', answeredAt: '2026-10-19T00:00:00Z' } },
  ])('keeps answer presence consistent with status %#', (fields) => {
    expect(GoalQuestionSchema.safeParse({ ...question, ...fields }).success).toBe(false);
  });

  it('rejects blank free-text answers after adding structured answers', () => {
    expect(GoalQuestionSchema.safeParse({
      ...question, status: 'answered',
      answer: { text: '  ', source: 'tui', answeredAt: '2026-10-19T00:00:00Z' },
    }).success).toBe(false);
  });
});
