vi.mock('../infra/goals/events.js', () => ({ saveManagerEvent: vi.fn(), readManagerEvents: doubles.readEvents }));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createGoal, hasGoalRegistrationArtifacts, registerReservedGoal } from '../infra/goals/service.js';
import { saveManagerEvent } from '../infra/goals/events.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import type { prepareGoalBranch } from '../infra/goals/git.js';
import { goalInput, goalRecord } from './helpers/goal-fixtures.js';

const doubles = vi.hoisted(() => ({
  assertAbsent: vi.fn(), create: vi.fn(), find: vi.fn(), refs: vi.fn(),
  prepare: vi.fn(), createBranch: vi.fn(), removeBranch: vi.fn(), project: vi.fn(),
  readEvents: vi.fn(),
}));
vi.mock('../infra/config/global/projectRegistry.js', () => ({ registerProject: doubles.project }));
vi.mock('../infra/goals/store.js', () => ({
  GoalStore: class {
    assertAbsent = doubles.assertAbsent;
    create = doubles.create;
    find = doubles.find;
  },
}));
vi.mock('../infra/goals/git-command.js', () => ({ runGoalGit: doubles.refs }));
vi.mock('../infra/goals/git.js', () => ({
  prepareGoalBranch: doubles.prepare,
  createGoalBranch: doubles.createBranch,
  removeGoalBranch: doubles.removeBranch,
}));

describe('Goal registration service', () => {
  const cwd = '/project';
  const request = () => ({
    cwd, ...goalInput(), id: goalRecord().id,
  });
  const registeredRecord = () => ({
    ...goalRecord(), creationOrigin: 'manager', questionRoute: 'human', createdAt: expect.any(String),
  });
  beforeEach(() => {
    vi.resetAllMocks();
    doubles.prepare.mockResolvedValue({
      branch: goalRecord().branch, startBranch: 'main', integrationBranch: 'main', commit: 'a'.repeat(40),
    });
    doubles.create.mockImplementation(async (goal: unknown) => goal);
    doubles.refs.mockResolvedValue({ output: Buffer.alloc(0), truncated: false, code: 0 });
    doubles.readEvents.mockReturnValue([{ event: { kind: 'registered', goalId: goalRecord().id } }]);
  });

  it('saves the approved record after creating its branch', async () => {
    expect(await createGoal(request())).toStrictEqual(registeredRecord());
    expect(doubles.assertAbsent).toHaveBeenCalledWith(goalRecord().id);
    expect(doubles.createBranch).toHaveBeenCalledWith(cwd, goalRecord().branch, 'a'.repeat(40));
    expect(doubles.createBranch.mock.invocationCallOrder[0]).toBeLessThan(doubles.create.mock.invocationCallOrder[0]!);
    expect(registerProject).toHaveBeenCalledExactlyOnceWith({
      globalConfigDirectory: process.env.TAKT_CONFIG_DIR,
      projectDirectory: cwd, command: 'manager', managerUsed: true,
    });
  });

  it.each([
    { creationOrigin: 'manager', questionRoute: 'human' },
    { creationOrigin: 'director', questionRoute: 'director' },
  ] as const)('registers a $creationOrigin goal with initial route $questionRoute', async ({ creationOrigin, questionRoute }) => {
    const directorProposal = { conversationId: `director-${'a'.repeat(64)}`, revision: 4 };
    const input = { ...request(), ...(creationOrigin === 'director'
      ? { creationOrigin, directorProposal } : { creationOrigin }) };

    const goal = await registerReservedGoal(input);

    expect(goal).toMatchObject({ creationOrigin, questionRoute });
    expect(doubles.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ creationOrigin, questionRoute }), undefined);
    if (creationOrigin === 'director') expect(goal.directorProposal).toEqual(directorProposal);
  });

  it.each([
    { creationOrigin: 'director' },
    ...[undefined, 'manager', 'director'].map((creationOrigin) => ({ creationOrigin,
      directorProposal: { conversationId: `director-${'a'.repeat(64)}`, revision: 4 } })),
  ])('rejects public creation metadata before any registration side effects %j', async (metadata) => {
    const input = { ...request(), ...metadata } as unknown as Parameters<typeof createGoal>[0];
    await expect(createGoal(input)).rejects.toThrow();
    expect(doubles.project).not.toHaveBeenCalled();
    expect(doubles.assertAbsent).not.toHaveBeenCalled();
    expect(doubles.prepare).not.toHaveBeenCalled();
    expect(doubles.createBranch).not.toHaveBeenCalled();
    expect(doubles.create).not.toHaveBeenCalled();
    expect(saveManagerEvent).not.toHaveBeenCalled();
  });

  it('requires a proposal reference for internal director registration before side effects', async () => {
    const input = { ...request(), creationOrigin: 'director' } as unknown as Parameters<typeof registerReservedGoal>[0];
    await expect(registerReservedGoal(input)).rejects.toThrow();
    expect(doubles.find).not.toHaveBeenCalled();
    expect(doubles.project).not.toHaveBeenCalled();
    expect(doubles.prepare).not.toHaveBeenCalled();
    expect(saveManagerEvent).not.toHaveBeenCalled();
  });

  it('recovers a manager registration without resetting the route changed after registration', async () => {
    const existing = { ...goalRecord(), creationOrigin: 'manager' as const, questionRoute: 'director' as const };
    doubles.find.mockReturnValue(existing);
    const input = { ...request(), creationOrigin: 'manager' as const };

    expect(await registerReservedGoal(input)).toEqual(existing);
    expect(doubles.create).not.toHaveBeenCalled();
    expect(doubles.createBranch).not.toHaveBeenCalled();
  });

  it('rejects recovery against a different creation origin before creating another goal', async () => {
    doubles.find.mockReturnValue({ ...goalRecord(), creationOrigin: 'manager', questionRoute: 'director' });
    const input = { ...request(), creationOrigin: 'director' as const,
      directorProposal: { conversationId: `director-${'a'.repeat(64)}`, revision: 4 } };

    await expect(registerReservedGoal(input)).rejects.toThrow();
    expect(doubles.find).toHaveBeenCalledWith(goalRecord().id);
    expect(doubles.create).not.toHaveBeenCalled();
    expect(doubles.createBranch).not.toHaveBeenCalled();
  });

  it('waits for branch preparation before creating or saving the goal', async () => {
    let finishPreparation!: (prepared: Awaited<ReturnType<typeof prepareGoalBranch>>) => void;
    doubles.prepare.mockReturnValue(new Promise<Awaited<ReturnType<typeof prepareGoalBranch>>>((resolve) => {
      finishPreparation = resolve;
    }));
    const creating = createGoal(request()).then((goal) => ({ goal }), (error: unknown) => ({ error }));
    try {
      await vi.waitFor(() => expect(doubles.prepare).toHaveBeenCalledExactlyOnceWith(cwd, goalRecord().id, undefined, undefined, undefined));
      expect(doubles.createBranch).not.toHaveBeenCalled();
      expect(doubles.create).not.toHaveBeenCalled();
    } finally {
      finishPreparation({ branch: goalRecord().branch, startBranch: 'main', integrationBranch: 'main', commit: 'b'.repeat(40) });
    }
    expect(await creating).toEqual({ goal: registeredRecord() });
    expect(doubles.createBranch).toHaveBeenCalledExactlyOnceWith(cwd, goalRecord().branch, 'b'.repeat(40));
    expect(doubles.createBranch.mock.invocationCallOrder[0]).toBeLessThan(doubles.create.mock.invocationCallOrder[0]!);
  });

  it('propagates preparation failure without creating or saving a branch', async () => {
    const error = new Error('commit verification failed');
    const preparation = Promise.reject(error);
    // await が未実装でも、未処理の rejection をほかのテストへ漏らさない。
    void preparation.catch(() => {});
    doubles.prepare.mockReturnValue(preparation);
    await expect(createGoal(request())).rejects.toThrow(error);
    expect(doubles.createBranch).not.toHaveBeenCalled();
    expect(doubles.create).not.toHaveBeenCalled();
    expect(doubles.removeBranch).not.toHaveBeenCalled();
  });

  it('rejects invalid input before saving or Git operations', async () => {
    await expect(createGoal({ ...request(), acceptanceCriteria: [] })).rejects.toThrow();
    expect(doubles.prepare).not.toHaveBeenCalled();
    expect(doubles.create).not.toHaveBeenCalled();
  });

  it('rejects a duplicate ID before Git operations', async () => {
    doubles.assertAbsent.mockImplementation(() => { throw new Error('duplicate'); });
    await expect(createGoal(request())).rejects.toThrow();
    expect(doubles.prepare).not.toHaveBeenCalled();
    expect(doubles.createBranch).not.toHaveBeenCalled();
  });

  it('does not publish or compensate when branch creation fails', async () => {
    const error = new Error('Git failed');
    doubles.createBranch.mockImplementation(() => { throw error; });
    await expect(createGoal(request())).rejects.toThrow(error);
    expect(doubles.create).not.toHaveBeenCalled();
    expect(doubles.removeBranch).not.toHaveBeenCalled();
  });

  it('compensates publication failure and permits a subsequent retry', async () => {
    doubles.create.mockRejectedValueOnce(new Error('publication failed'));
    await expect(createGoal(request())).rejects.toThrow();
    expect(doubles.removeBranch).toHaveBeenCalledWith(cwd, goalRecord().branch, 'a'.repeat(40));
    expect(await createGoal(request())).toEqual(registeredRecord());
  });

  it('reports a saved goal or matching branch as a registration artifact', async () => {
    doubles.find.mockReturnValue(goalRecord());
    expect(await hasGoalRegistrationArtifacts(cwd, goalRecord().id)).toBe(true);
    expect(doubles.refs).not.toHaveBeenCalled();

    doubles.find.mockReturnValue(undefined);
    doubles.refs.mockResolvedValueOnce({ output: Buffer.from(`refs/heads/takt/20261112T0000-goal-${goalRecord().id.slice(0, 8)}\n`), truncated: false, code: 0 });
    expect(await hasGoalRegistrationArtifacts(cwd, goalRecord().id)).toBe(true);
  });

  it('reports no registration artifacts only after confirming there is no goal or matching branch', async () => {
    doubles.find.mockReturnValue(undefined);
    doubles.refs.mockResolvedValueOnce({ output: Buffer.alloc(0), truncated: false, code: 0 });

    expect(await hasGoalRegistrationArtifacts(cwd, goalRecord().id)).toBe(false);
    expect(doubles.refs).toHaveBeenCalledWith(cwd,
      ['for-each-ref', '--format=%(refname)', `refs/heads/takt/*-goal-${goalRecord().id.slice(0, 8)}`], 1024, undefined);
  });

  it('keeps a reservation when its branch list is truncated and artifacts cannot be ruled out', async () => {
    doubles.find.mockReturnValue(undefined);
    doubles.refs.mockResolvedValueOnce({ output: Buffer.alloc(1024), truncated: true, code: 0 });

    expect(await hasGoalRegistrationArtifacts(cwd, goalRecord().id)).toBe(true);
  });

  it.each(['references', 'project', 'branch'] as const)('stops registration aborted during %s preparation before any branch, goal or event', async (boundary) => {
    const controller = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const boundaryCall = boundary === 'references' ? doubles.refs : boundary === 'project' ? doubles.project : doubles.prepare;
    if (boundary === 'references') doubles.refs.mockImplementationOnce(async () => { await gate; return { output: Buffer.alloc(0), truncated: false, code: 0 }; });
    else if (boundary === 'project') doubles.project.mockImplementationOnce(async () => { await gate; });
    else doubles.prepare.mockImplementationOnce(async () => { await gate; return { branch: goalRecord().branch, startBranch: 'main', integrationBranch: 'main', commit: 'a'.repeat(40) }; });
    const abort = new Error('cancel registration');
    const registering = registerReservedGoal(request(), controller.signal);
    const rejected = expect(registering).rejects.toBe(abort);
    try {
      await vi.waitFor(() => expect(boundaryCall).toHaveBeenCalledOnce());
      controller.abort(abort);
    } finally { release(); }
    await rejected;
    expect(doubles.createBranch).not.toHaveBeenCalled();
    expect(doubles.create).not.toHaveBeenCalled();
    expect(saveManagerEvent).not.toHaveBeenCalled();
    expect(doubles.removeBranch).not.toHaveBeenCalled();
    if (boundary === 'references') expect(registerProject).not.toHaveBeenCalled();
    if (boundary === 'project') expect(doubles.prepare).not.toHaveBeenCalled();
  });

  it('keeps a committed registration successful when cancellation arrives after goal publication', async () => {
    const controller = new AbortController();
    doubles.create.mockImplementationOnce(async () => { controller.abort(); });
    expect(await createGoal(request(), controller.signal)).toEqual(registeredRecord());
    expect(saveManagerEvent).toHaveBeenCalledExactlyOnceWith(cwd, { kind: 'registered', goalId: goalRecord().id }, undefined);
    expect(doubles.removeBranch).not.toHaveBeenCalled();
  });
});


it('saves the approved specifications and rejects recovery against different specifications', async () => {
  vi.resetAllMocks();
  const specifications = { gherkin: 'Feature: Export', quint: 'module export {}', alloy: 'sig Export {}' };
  doubles.prepare.mockResolvedValue({ branch: goalRecord().branch, startBranch: 'main', integrationBranch: 'main', commit: 'a'.repeat(40) });
  doubles.create.mockImplementation(async (goal: unknown) => goal);
  const input = { cwd: '/project', ...goalInput(), id: goalRecord().id, specifications };
  expect(await createGoal(input)).toMatchObject({ specifications });
  doubles.find.mockReturnValue({ ...goalRecord(), specifications });
  await expect(registerReservedGoal({ ...input, specifications: { gherkin: 'Feature: Different' } })).rejects.toThrow('conflicts');
});
