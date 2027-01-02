import { basename, dirname, join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GoalStore } from '../infra/goals/store.js';
import { GoalQuestionSchema } from '../infra/goals/schema.js';
import {
  addGoalQuestion, answerGoalQuestion,
  withdrawGoalQuestion,
} from '../infra/goals/questions.js';
import { goalId, goalRecord } from './helpers/goal-fixtures.js';
import type { writePrivateFile } from '../shared/utils/private-file.js';

const doubles = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), lstat: vi.fn(), lock: vi.fn() }));
vi.mock('node:fs', async (original) => ({
  ...await original<typeof import('node:fs')>(),
  mkdtempSync: (prefix: string) => `${prefix}fixture`,
  renameSync: (source: string, target: string) => {
    for (const [file, content] of files) {
      if (dirname(file) !== source) continue;
      files.delete(file);
      files.set(join(target, basename(file)), content);
    }
  },
}));
vi.mock('../infra/fs/file-lock.js', () => ({ acquireFileLock: doubles.lock }));
vi.mock('../infra/goals/execution-lock.js', () => ({ withGoalExecutionLockAsync: async (_cwd: string, action: () => unknown) => action() }));
vi.mock('../shared/utils/private-file.js', () => ({
  readPrivateFileState: doubles.read, writePrivateFile: doubles.write, ensurePrivateDirectory: vi.fn(),
  capturePrivateDirectoryReadSnapshot: vi.fn(), assertPrivateDirectoryReadSnapshot: vi.fn(),
}));
vi.mock('../shared/utils/private-path-identity.js', () => ({ assertSafePath: vi.fn(), lstatOrUndefined: doubles.lstat }));

const path = join('/project', '.takt', 'goals', goalId, 'goal.json');
const questionId = '650e8400-e29b-41d4-a716-446655440001';
const now = '2026-10-19T01:00:00.000Z';
const operation = { toolName: 'Bash', args: '{"command":"git status"}', cwd: '/project' };
let files: Map<string, string>;

beforeEach(() => {
  vi.resetAllMocks();
  files = new Map();
  doubles.lstat.mockImplementation((directory: string) =>
    [...files.keys()].some((file) => dirname(file) === directory) ? {} : undefined);
  doubles.lock.mockResolvedValue(() => {});
  doubles.read.mockImplementation((file: string) => {
    const content = files.get(file);
    return content === undefined ? { state: { exists: false } } : { content: Buffer.from(content) };
  });
  doubles.write.mockImplementation((file: string, content: string, publication?: Parameters<typeof writePrivateFile>[2]) => {
    publication?.beforePublish();
    files.set(file, content);
    publication?.afterPublish();
  });
});

describe('inquiry persistence through GoalStore', () => {
  it('reads legacy goal routing and respondent defaults without rewriting the saved JSON', async () => {
    const legacyGoal: Record<string, unknown> = { ...goalRecord() };
    delete legacyGoal.creationOrigin;
    delete legacyGoal.questionRoute;
    const legacy = JSON.stringify({ ...legacyGoal, questions: [{
      id: questionId, body: '形式はどれですか', recipient: 'human', status: 'answered',
      answer: { text: 'JSON', source: 'mcp', answeredAt: now },
    }] });
    files.set(path, legacy);

    const restored = await new GoalStore('/project').get(goalId);

    expect(restored).toMatchObject({ creationOrigin: 'manager', questionRoute: 'human', questions: [{
      recipient: 'human', questionType: 'routine', answer: { text: 'JSON', source: 'mcp', answeredBy: 'human' },
    }] });
    expect(doubles.write).not.toHaveBeenCalled();
    expect(files.get(path)).toBe(legacy);
  });

  it.each([
    { answeredBy: 'human', source: 'tui' },
    { answeredBy: 'human', source: 'slack' },
    { answeredBy: 'human', source: 'mcp' },
    { answeredBy: 'director', source: 'mcp' },
  ] as const)('writes and restores $answeredBy answers through $source without inferring authorship from source', async ({ answeredBy, source }) => {
    const question = GoalQuestionSchema.parse({
      id: questionId, body: '形式はどれですか', kind: 'question', questionType: 'routine',
      recipient: answeredBy, status: 'answered', answer: { text: 'JSON', source, answeredBy, answeredAt: now },
    });
    const goal = { ...goalRecord(), creationOrigin: 'manager' as const, questionRoute: answeredBy, questions: [question] };
    const store = new GoalStore('/project');

    await store.create(goal);

    expect(JSON.parse(files.get(path)!)).toMatchObject({
      creationOrigin: 'manager', questionRoute: answeredBy, questions: [{ answer: { source, answeredBy } }],
    });
    expect((await new GoalStore('/project').get(goalId)).questions?.[0]).toEqual(question);
  });

  it('loads a goal with retired PR failure state and removes it on the next write', async () => {
    const legacy = JSON.stringify({ ...goalRecord(), pullRequestFailure: { error: 'push failed' } });
    files.set(path, legacy);
    const store = new GoalStore('/project');
    expect(await store.get(goalId)).toEqual({ ...goalRecord(), creationOrigin: 'manager', questionRoute: 'human' });
    expect(files.get(path)).toBe(legacy);
    await store.update(goalId, (goal) => goal);
    expect(JSON.parse(files.get(path)!)).not.toHaveProperty('pullRequestFailure');
  });

  it.each([false, true])('notifies after publishing the answer and before releasing the lock (release failure=%s)', async (failure) => {
    const created = addGoalQuestion(goalRecord(), { body: 'Choose output format' });
    const store = new GoalStore('/project');
    await store.create(created.goal);
    const onSaved = vi.fn(() => {
      expect(JSON.parse(files.get(path)!).questions[0]).toMatchObject({
        status: 'answered', answer: { text: 'CSV with headers', source: 'tui' },
      });
    });
    const error = new Error('lock release failed');
    doubles.lock.mockResolvedValueOnce(() => {
      expect(onSaved).toHaveBeenCalledOnce();
      if (failure) throw error;
    });
    const saving = store.update(goalId, (goal) => answerGoalQuestion(goal, created.questionId, { text: 'CSV with headers' }, 'tui', 'human'), onSaved);
    if (failure) await expect(saving).rejects.toBe(error);
    else expect(await saving).toEqual(await store.get(goalId));
    expect(onSaved).toHaveBeenCalledOnce();
    expect((await store.get(goalId)).questions![0]).toMatchObject({ status: 'answered' });
  });

  it.each(['validation', 'write'] as const)('does not notify or change the saved inquiry on %s failure before publication', async (failure) => {
    const created = addGoalQuestion(goalRecord(), { body: 'Choose output format' });
    const store = new GoalStore('/project');
    await store.create(created.goal);
    const before = files.get(path);
    const onSaved = vi.fn();
    if (failure === 'write') doubles.write.mockImplementationOnce(() => { throw new Error('write failed'); });
    await expect(store.update(goalId, (goal) => failure === 'validation'
      ? { ...goal, objective: '' } : answerGoalQuestion(goal, created.questionId, { text: 'CSV with headers' }, 'tui', 'human'), onSaved)).rejects.toThrow();
    expect(onSaved).not.toHaveBeenCalled();
    expect(files.get(path)).toBe(before);
    expect((await store.get(goalId)).questions![0]).toMatchObject({ status: 'pending' });
  });

  it.each(['write', 'release'] as const)('propagates %s failure to callers without a save notification', async (failure) => {
    const store = new GoalStore('/project');
    await store.create(goalRecord());
    const error = new Error('update failed');
    if (failure === 'write') doubles.write.mockImplementationOnce(() => { throw error; });
    else doubles.lock.mockResolvedValueOnce(() => { throw error; });
    await expect(store.update(goalId, (goal) => ({ ...goal, objective: 'Updated objective' }))).rejects.toBe(error);
    expect((await store.get(goalId)).objective).toBe(failure === 'write' ? goalRecord().objective : 'Updated objective');
  });

  it('writes and restores an optional permission proposal without mixing it with the inquiry body', async () => {
    const input = { kind: 'approval' as const, body: 'この操作を許可しますか', operation,
      permissionProposal: 'この作業場所でgit statusを実行することを許可する' };
    const created = addGoalQuestion(goalRecord(), input);
    const store = new GoalStore('/project');

    await store.create(created.goal);
    const restored = await store.get(goalId);

    expect(restored.questions?.[0]).toMatchObject({ body: input.body, permissionProposal: input.permissionProposal });
    expect(JSON.parse(files.get(path)!).questions[0]).toMatchObject({ permissionProposal: input.permissionProposal });
    await store.update(goalId, (current) => answerGoalQuestion(current, created.questionId, { decision: 'allow', scope: 'project', text: '回答コメント' }, 'tui', 'human'));
    expect((await store.get(goalId)).questions?.[0]).toMatchObject({ permissionProposal: input.permissionProposal,
      answer: { decision: 'allow', scope: 'project', text: '回答コメント' } });
  });

  it('reads legacy JSON without kind as questions while retaining answers and only writes explicit kinds on update', async () => {
    const pending = { id: questionId, recipient: 'human', body: '形式はどれですか', status: 'pending' };
    const answered = { ...pending, id: '650e8400-e29b-41d4-a716-446655440002', status: 'answered',
      answer: { text: 'JSON', source: 'tui', answeredAt: now } };
    const withdrawn = { ...pending, id: '650e8400-e29b-41d4-a716-446655440003', status: 'withdrawn' };
    const legacy = JSON.stringify({ ...goalRecord(), questions: [pending, answered, withdrawn] });
    files.set(path, legacy);
    const store = new GoalStore('/project');

    const restored = await store.get(goalId);

    expect(restored.questions).toEqual([
      { ...pending, kind: 'question', questionType: 'routine' },
      { ...answered, kind: 'question', questionType: 'routine', answer: { ...answered.answer, answeredBy: 'human' } },
      { ...withdrawn, kind: 'question', questionType: 'routine' },
    ]);
    expect(doubles.write).not.toHaveBeenCalled();
    expect(files.get(path)).toBe(legacy);
    await store.update(goalId, (current) => current);
    expect(JSON.parse(files.get(path)!).questions).toEqual(restored.questions);
  });

  it('writes and restores all three kinds and operation targets', async () => {
    const question = addGoalQuestion(goalRecord(), { body: '形式はどれですか' });
    const approval = addGoalQuestion(question.goal, { kind: 'approval', body: '操作を許可しますか', operation, targetSha: 'a'.repeat(40) });
    const request = addGoalQuestion(approval.goal, { kind: 'operation_request', body: '認証を更新してください', targetSha: 'b'.repeat(40) });
    const store = new GoalStore('/project');

    await store.create(request.goal);

    expect(JSON.parse(files.get(path)!).questions.map((entry: { kind?: string }) => entry.kind))
      .toEqual(['question', 'approval', 'operation_request']);
    const restored = await store.get(goalId);
    expect(restored.questions).toEqual(request.goal.questions);
    expect(restored.questions?.[1]).toMatchObject({ operation, targetSha: 'a'.repeat(40) });
    expect(restored.questions?.[2]).toMatchObject({ targetSha: 'b'.repeat(40) });
  });

  it.each(['once', 'goal', 'project', 'workspace', 'global'] as const)('retains an allowed decision with %s scope after saving and restoring', async (scope) => {
    const created = addGoalQuestion(goalRecord(), { kind: 'approval', body: '操作を許可しますか', operation });
    const store = new GoalStore('/project');
    await store.create(created.goal);
    await store.update(goalId, (current) => answerGoalQuestion(current, created.questionId, { decision: 'allow', scope }, 'tui', 'human'));

    const restored = await store.get(goalId);

    expect(restored.questions?.[0]?.answer).toMatchObject({ text: '', decision: 'allow', scope });
  });

  it('retains a reasonless denial without granting a default scope', async () => {
    const created = addGoalQuestion(goalRecord(), { kind: 'approval', body: '操作を許可しますか', operation });
    const store = new GoalStore('/project');
    await store.create(created.goal);
    await store.update(goalId, (current) => answerGoalQuestion(current, created.questionId, { decision: 'deny' }, 'tui', 'human'));

    const restored = await store.get(goalId);

    expect(restored.questions?.[0]?.answer).toMatchObject({ text: '', decision: 'deny' });
    expect(restored.questions?.[0]?.answer?.scope).toBeUndefined();
  });

  it.each(['completed', 'unable'] as const)('retains the structured %s operation report', async (report) => {
    const created = addGoalQuestion(goalRecord(), { kind: 'operation_request', body: '認証を更新してください' });
    const store = new GoalStore('/project');
    await store.create(created.goal);
    await store.update(goalId, (current) => answerGoalQuestion(current, created.questionId, { report }, 'tui', 'human'));

    expect((await store.get(goalId)).questions?.[0]?.answer).toMatchObject({ text: '', report });
  });

  it('retains withdrawal reason and time through the existing store update', async () => {
    const created = addGoalQuestion(goalRecord(), { body: '形式はどれですか' });
    const store = new GoalStore('/project');
    await store.create(created.goal);
    const saved = await store.update(goalId, (current) => withdrawGoalQuestion(current, created.questionId, '不要になりました'));

    expect((await store.get(goalId)).questions).toEqual(saved.questions);
    expect(saved.questions?.[0]).toMatchObject({ status: 'withdrawn', withdrawalReason: '不要になりました', withdrawnAt: expect.any(String) });
  });
});
