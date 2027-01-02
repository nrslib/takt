vi.mock('../infra/goals/branch-sync.js', () => ({ synchronizeGoalBranch: vi.fn(async () => ({ status: 'unchanged', localSha: 'a'.repeat(40) })) }));
vi.mock('../infra/goals/events.js', () => ({ saveManagerEvent: vi.fn() }));
vi.mock('../infra/goals/agreement-lock.js', () => ({ withGoalAgreementLock: agreement.lock }));
vi.mock('../infra/goals/origin.js', async (original) => ({
  ...await original<typeof import('../infra/goals/origin.js')>(),
  hasGoalOrigin: goalOrigin.has,
}));
import { saveManagerEvent } from '../infra/goals/events.js';
import { synchronizeGoalBranch } from '../infra/goals/branch-sync.js';
import { projectManagerDisplayEvents } from '../features/manager/savedEvents.js';
import { GoalPullRequestUnavailableError, prepareGoalPullRequest } from '../infra/goals/pull-request.js';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { checkGoalCompletion,completeGoal,integrateGoalTask,reopenGoal,updateGoalBranches } from '../infra/goals/integration.js';
import type { Goal,GoalQuestion } from '../infra/goals/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';
import { goalAgreement, reviseGoalDefinition } from '../infra/goals/revision.js';
import { conversationId } from '../infra/conversations/identity.js';
import type { TaskState } from '../infra/task/types.js';
const doubles = vi.hoisted(() => ({ get: vi.fn(), getSync: vi.fn(), registeredTarget: vi.fn(), list: vi.fn(), update: vi.fn(), tasks: vi.fn(), merge: vi.fn(), resume: vi.fn(), localMerge: vi.fn(), sha: vi.fn(), remoteSha: vi.fn(), gitText: vi.fn(), included: vi.fn(), contentIncluded: vi.fn(), worktrees: vi.fn(), diff: vi.fn(), environment: vi.fn(), gitSync: vi.fn(), hasMergeBase: vi.fn(), gitProcess: vi.fn() }));
const agreement = vi.hoisted(() => ({ lock: vi.fn() }));
const goalOrigin = vi.hoisted(() => ({ has: vi.fn() }));
vi.mock('../shared/utils/spawn.js', () => ({ spawnManagedProcess: doubles.gitProcess }));
const standalone = vi.hoisted(() => ({ construct: vi.fn(), create: vi.fn(), answer: vi.fn(), withdraw: vi.fn() }));
const clones = vi.hoisted(() => ({ cleanup: vi.fn(), load: vi.fn() }));
vi.mock('../infra/task/clone.js', () => ({ cleanupOrphanedClone: clones.cleanup }));
vi.mock('../infra/task/clone-meta.js', () => ({ loadCloneMeta: clones.load }));
const github = vi.hoisted(() => ({ command: vi.fn() }));
const publication = vi.hoisted(() => ({ git: vi.fn(), find: vi.fn(), details: vi.fn(), create: vi.fn() }));
vi.mock('../infra/github/pr-command.js', () => ({ runPrCommand: github.command }));
vi.mock('../infra/config/resolveConfigValue.js', () => ({
  resolveConfigValue: (_cwd: string, key: string) => key === 'prSummary' ? { enabled: false } : 'github',
}));
vi.mock('../infra/github/GitHubProvider.js', () => ({ GitHubProvider: class {
  findExistingPr = publication.find;
  fetchPrDetails = publication.details;
  createPullRequest = publication.create;
} }));
vi.mock('../infra/goals/standalone-inquiries.js', () => ({ StandaloneInquiryStore: class {
  constructor() { standalone.construct(); }
  create = standalone.create; answer = standalone.answer; withdraw = standalone.withdraw;
} }));
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawnSync: doubles.gitSync }));
vi.mock('../infra/task/git-environment.js', () => ({ buildSafeGitEnvironment: doubles.environment }));
vi.mock('../infra/goals/store.js', () => ({ GoalStore: class { get = doubles.get; getSync = doubles.getSync; readRegisteredIntegrationBranch = doubles.registeredTarget; list = doubles.list; update = doubles.update; } }));
vi.mock('../infra/task/runner.js', () => ({ TaskRunner: class {
  listTaskStateItems = doubles.tasks;
  async readTaskSnapshotForSave() { return { states: doubles.tasks(), items: [] }; }
} }));
function taskRecords() {
  return { tasks: (doubles.tasks() as TaskState[]).map(({ name, goalId, mergeTask, status }) =>
    ({ name, goal_id: goalId, merge_task: mergeTask, status })) };
}
vi.mock('../infra/task/store.js', () => ({ TaskStore: class {
  async save(_signal: AbortSignal | undefined, action: (store: { read: typeof taskRecords }) => unknown) {
    return action({ read: taskRecords });
  }
} }));
vi.mock('../infra/goals/merge-git.js', () => ({
  mergeGoalBranch: doubles.merge, mergeGoalShaIntoLocalTarget: doubles.localMerge,
  resumeGoalBranchMerge: doubles.resume, targetWorktrees: doubles.worktrees,
}));
vi.mock('../infra/goals/git-command.js', async (original) => ({
  ...await original<typeof import('../infra/goals/git-command.js')>(),
  resolveGoalBranchSha: doubles.sha, isGoalCommitIncluded: doubles.included, isGoalContentIncluded: doubles.contentIncluded,
  fetchGoalIntegrationBranchSha: doubles.remoteSha,
  hasGoalMergeBase: doubles.hasMergeBase,
  goalGitText: doubles.gitText,
  runGoalGit: publication.git,
}));
vi.mock('../infra/goals/diff-summary.js', () => ({ readGoalDiffSummary: doubles.diff, GOAL_DIFF_MAX_FILES: 50 }));
vi.mock('../infra/goals/pull-request.js', async (original) => ({
  ...await original<typeof import('../infra/goals/pull-request.js')>(),
  prepareGoalPullRequest: vi.fn(),
}));
const sourceSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);
const correctionInputs = ['takt_complete_goal', 'expectedSha', 'summary', 'humanChecks', 'takt_check_goal_completion'];
const policy = { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true };
const now = '2026-10-19T03:00:00.000Z';
const earlier = '2026-10-19T01:00:00.000Z';
const completionReason = expect.stringMatching(/^(?!.*\b(?:not|never)\b)(?=.*\bgoal\b).*\bcomplet(?:e|ed)\b/i);

it.each(['Goal was completed', 'Goal was successfully completed', 'This goal is complete.'])(
  'accepts an affirmative completion reason: %s', (reason) => {
    expect(reason).toEqual(completionReason);
  },
);
it.each(['Goal was not completed', 'Goal was never completed', 'Goal was aborted', '', undefined])(
  'rejects a reason that does not affirm completion: %s', (reason) => {
    expect(reason).not.toEqual(completionReason);
  },
);

function pendingInquiry(id: string, kind: NonNullable<GoalQuestion['kind']>): GoalQuestion {
  return { id, kind, questionType: 'routine', recipient: 'human', body: '確認してください', status: 'pending', createdAt: earlier,
    options: ['続行', '中止'], recommendation: '続行', targetSha: sourceSha,
    ...(kind === 'approval' ? { operation: {
      toolName: 'Bash', args: '{"command":"git status"}', cwd: '/project', argsDigest: 'c'.repeat(64),
    } } : {}),
  };
}
function completionInquiries(): GoalQuestion[] {
  return [
    pendingInquiry('650e8400-e29b-41d4-a716-446655440001', 'question'),
    pendingInquiry('650e8400-e29b-41d4-a716-446655440002', 'approval'),
    pendingInquiry('650e8400-e29b-41d4-a716-446655440003', 'operation_request'),
    { ...pendingInquiry('650e8400-e29b-41d4-a716-446655440004', 'approval'), status: 'answered',
      answer: { answeredBy: 'human' as const, text: '確認済み', decision: 'allow', scope: 'goal', source: 'slack', answeredAt: earlier }, consumedAt: earlier },
    { ...pendingInquiry('650e8400-e29b-41d4-a716-446655440005', 'question'), status: 'withdrawn',
      withdrawalReason: 'No longer needed', withdrawnAt: earlier },
  ];
}
let goal: Goal;
let sourceRefSha: string;
let localTargetRefSha: string;
function syncGitResult(args: string[], target: string, included: boolean) {
  const tree = 'f'.repeat(40);
  let output: string;
  let status = 0;
  if (args.includes('--is-ancestor')) {
    output = ''; status = 1;
  } else if (args.includes('merge-tree')) {
    output = `${included ? tree : 'e'.repeat(40)}\n`;
  } else if (args.includes('rev-parse')) {
    output = `${args.some((arg) => arg.endsWith('^{tree}')) ? tree : target}\n`;
  } else {
    throw new Error(`Unexpected Git command: ${args.join(' ')}`);
  }
  const stdout = Buffer.from(output);
  const stderr = Buffer.alloc(0);
  return { pid: 1, output: [null, stdout, stderr], stdout, stderr, status, signal: null };
}
beforeEach(() => {
  vi.resetAllMocks(); goal = goalRecord();
  sourceRefSha = sourceSha;
  localTargetRefSha = sourceSha;
  agreement.lock.mockImplementation(async (_cwd: string, _id: string, _signal: AbortSignal | undefined,
    action: (measureWrite: import('../infra/daemon/lock.js').MeasureSaveWrite) => Promise<unknown>) => action((write) => write()));
  goalOrigin.has.mockResolvedValue(false);
  doubles.hasMergeBase.mockResolvedValue(true);
  clones.load.mockReturnValue({ clonePath: '/takt-worktrees/task-clone' });
  github.command.mockRejectedValue(new Error('GitHub fake is unavailable'));
  vi.mocked(prepareGoalPullRequest).mockResolvedValue({ number: 1950, url: 'https://github.com/example/project/pull/1950' });
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now);
  doubles.get.mockImplementation(async () => structuredClone(goal));
  doubles.getSync.mockImplementation(() => structuredClone(goal));
  doubles.registeredTarget.mockReturnValue(goal.integrationBranch);
  doubles.list.mockImplementation(async () => ({ goals: [goal], errors: [] }));
  doubles.update.mockImplementation(async (_id: string, transform: (current: Goal) => Goal, onSaved?: () => void,
    _measureWrite?: unknown, publication?: { beforePublish?: () => void; verifyTasks?: (tasks: ReturnType<typeof taskRecords>) => void }) => {
    const saved = transform(goal);
    if (publication?.verifyTasks !== undefined) publication.verifyTasks(taskRecords());
    publication?.beforePublish?.();
    goal = saved;
    onSaved?.();
    return structuredClone(goal);
  });
  doubles.tasks.mockReturnValue([{ name: 'task', goalId: goal.id, goalPurpose: '入力を検証する', status: 'completed', branch: 'takt/result', completion: { branch: 'takt/result' } }]);
  doubles.sha.mockResolvedValue(sourceSha); doubles.included.mockResolvedValue(false); doubles.contentIncluded.mockResolvedValue(false);
  doubles.remoteSha.mockImplementation((...args: unknown[]) => doubles.sha(...args));
  doubles.gitText.mockResolvedValue('');
  doubles.merge.mockImplementation(async (_cwd, _source, _target, _signal, save) => ({
    status: 'merged', sha: targetSha, saved: await save(targetSha, vi.fn(), vi.fn()),
  }));
  doubles.worktrees.mockResolvedValue([]);
  doubles.diff.mockResolvedValue({ filesChanged: 1, additions: 2, deletions: 1, files: [], truncated: false, totalsTruncated: false });
  doubles.environment.mockResolvedValue({});
  doubles.gitSync.mockImplementation((_command: string, args: string[]) => {
    const ref = args.at(-1);
    if (ref === `refs/heads/${goal.branch}`) return syncGitResult(args, sourceRefSha, false);
    if (ref === `refs/heads/${goal.integrationBranch}`) return syncGitResult(args, localTargetRefSha, false);
    return syncGitResult(args, targetSha, false);
  });
});
afterEach(() => vi.useRealTimers());

it('refuses a remote result before reading or merging its claimed artifact branch', async () => {
  const task = doubles.tasks()[0];
  doubles.tasks.mockReturnValue([{ ...task, remoteAssignment: { executionId: 'remote-execution' } }]);
  await expect(integrateGoalTask('/project', goal.id, task.name, sourceSha, undefined, policy, 'en', false))
    .rejects.toThrow('Remote task artifacts have not been received and verified');
  expect(doubles.sha).not.toHaveBeenCalled();
  expect(doubles.merge).not.toHaveBeenCalled();
});

describe('completion from the saved merged PR', () => {
  function prResponse(overrides: Record<string, unknown> = {}) {
    return JSON.stringify({ number: 1950, url: goal.pullRequest!.url,
      headRefName: goal.branch, baseRefName: goal.integrationBranch,
      headRefOid: sourceSha, baseRefOid: 'c'.repeat(40), mergeCommit: { oid: targetSha }, state: 'MERGED', ...overrides });
  }

  beforeEach(async () => {
    await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
    doubles.remoteSha.mockResolvedValue(targetSha);
    doubles.update.mockClear();
    doubles.contentIncluded.mockClear();
    github.command.mockResolvedValue(prResponse());
  });

  it.each(['awaiting_merge', 'created'] as const)('completes a %s goal from its merged PR despite different content', async (status) => {
    goal = { ...goal, status, questions: completionInquiries() };
    const completion = structuredClone(goal.completion);
    const result = await checkGoalCompletion('/project', goal.id, undefined, policy);
    expect(result).toMatchObject({ included: true, targetSha, goal: { status: 'completed' } });
    expect(goal.completion).toEqual({ ...completion, targetBranch: 'main', targetSha });
    expect(goal.questions?.filter((question) => question.status === 'pending')).toEqual([]);
    expect(goal.notifications?.filter((notification) => notification.kind === 'completed'))
      .toEqual([expect.objectContaining({ body: 'evidence' })]);
    expect(doubles.contentIncluded).not.toHaveBeenCalled();
    const args = github.command.mock.calls[0]![0] as string[];
    expect(args.slice(0, 3)).toEqual(['pr', 'view', goal.pullRequest!.url]);
    expect(args[args.indexOf('--json') + 1]?.split(',')).toEqual(expect.arrayContaining([
      'number', 'url', 'headRefName', 'baseRefName', 'state', 'baseRefOid', 'mergeCommit',
    ]));
    expect(doubles.merge).not.toHaveBeenCalled();
  });

  it('accepts a merged PR whose head SHA differs from the approved SHA', async () => {
    github.command.mockResolvedValue(prResponse({ headRefOid: 'c'.repeat(40) }));
    expect(await checkGoalCompletion('/project', goal.id, undefined, policy))
      .toMatchObject({ included: true, goal: { status: 'completed', completion: { goalSha: sourceSha } } });
  });

  it.each([
    { status: 'awaiting_merge', included: false }, { status: 'awaiting_merge', included: true },
    { status: 'created', included: false }, { status: 'created', included: true },
  ] as const)('uses content comparison for a $status goal when the merged PR has no merge commit and inclusion is $included', async ({ status, included }) => {
    goal = { ...goal, status };
    github.command.mockResolvedValue(prResponse({ mergeCommit: null }));
    doubles.contentIncluded.mockResolvedValue(included);
    const before = structuredClone(goal);

    const result = await checkGoalCompletion('/project', goal.id, undefined, policy);

    expect(result).toMatchObject({ included, goal: { status: included ? 'completed' : status } });
    expect(doubles.remoteSha).toHaveBeenLastCalledWith('/project', goal.integrationBranch, undefined);
    expect(doubles.contentIncluded).toHaveBeenCalledWith('/project', sourceSha, targetSha, undefined);
    if (included) expect(goal.completion?.targetSha).toBe(targetSha);
    else {
      expect(goal).toEqual(before);
      expect(doubles.update).not.toHaveBeenCalled();
    }
  });

  it('completes a merged PR into the saved integration branch when it is not main', async () => {
    goal = { ...goal, integrationBranch: 'release', completion: { ...goal.completion!, targetBranch: 'release' } };
    github.command.mockResolvedValue(prResponse());
    expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toMatchObject({ included: true,
      goal: { status: 'completed', completion: { targetBranch: 'release', targetSha } } });
  });

  it.each([
    { condition: 'open', response: { state: 'OPEN' } },
    { condition: 'different head branch', response: { headRefName: 'takt/another-goal' } },
    { condition: 'different base branch', response: { baseRefName: 'develop' } },
    { condition: 'different PR number', response: { number: 1951 } },
    { condition: 'different repository URL', response: { url: 'https://github.com/other/project/pull/1950' } },
    { condition: 'missing head branch', response: { headRefName: undefined } },
    { condition: 'invalid target SHA', response: { baseRefOid: 'invalid' } },
    { condition: 'invalid merge commit SHA', response: { mergeCommit: { oid: 'invalid' } } },
  ])('uses content comparison for $condition', async ({ response }) => {
    github.command.mockResolvedValue(prResponse(response));
    const before = structuredClone(goal);
    expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toEqual({ included: false, goal: before });
    expect(goal).toEqual(before);
    expect(doubles.contentIncluded).toHaveBeenCalledWith('/project', sourceSha, targetSha, undefined);
  });

  it.each([false, true])('keeps a matching closed PR awaiting merge when content inclusion is %s without completion effects', async (included) => {
    goal = { ...goal, questions: completionInquiries() };
    github.command.mockResolvedValue(prResponse({ state: 'CLOSED' }));
    doubles.contentIncluded.mockResolvedValue(included);
    const before = structuredClone(goal);

    expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toEqual({ included: false, goal: before });

    expect(goal).toEqual(before);
    expect(doubles.update).not.toHaveBeenCalled();
    expect(goal.questions?.filter((question) => question.status === 'pending')).toHaveLength(3);
    expect(goal.notifications?.filter((notification) => notification.kind === 'completed')).toEqual([]);
  });

  it.each(['no saved PR', 'unauthenticated', 'network failure', 'invalid JSON', 'open PR', 'different head', 'different base', 'closed PR with different head', 'closed PR with different base'])(
    'preserves both content comparison outcomes with %s', async (condition) => {
      if (condition === 'no saved PR') delete goal.pullRequest;
      else if (condition === 'invalid JSON') github.command.mockResolvedValue('{');
      else if (condition === 'open PR') github.command.mockResolvedValue(prResponse({ state: 'OPEN' }));
      else if (condition === 'different head') github.command.mockResolvedValue(prResponse({ headRefName: 'other' }));
      else if (condition === 'different base') github.command.mockResolvedValue(prResponse({ baseRefName: 'develop' }));
      else if (condition === 'closed PR with different head') github.command.mockResolvedValue(prResponse({ state: 'CLOSED', headRefName: 'other' }));
      else if (condition === 'closed PR with different base') github.command.mockResolvedValue(prResponse({ state: 'CLOSED', baseRefName: 'develop' }));
      else github.command.mockRejectedValue(new Error(condition));
      const before = structuredClone(goal);
      expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toEqual({ included: false, goal: before });
      doubles.contentIncluded.mockResolvedValue(true);
      expect(await checkGoalCompletion('/project', goal.id, undefined, policy))
        .toMatchObject({ included: true, goal: { status: 'completed', completion: { goalSha: sourceSha } } });
      if (condition === 'no saved PR') expect(github.command).not.toHaveBeenCalled();
    },
  );

  it.each(['status', 'approval'])('rejects a closed PR result after the saved %s changes during lookup', async (changed) => {
    const response = prResponse({ state: 'CLOSED' });
    github.command.mockImplementation(async () => {
      goal = changed === 'status' ? { ...goal, status: 'created' }
        : { ...goal, completion: { ...goal.completion!, goalSha: 'd'.repeat(40) } };
      return response;
    });

    await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow();

    expect(doubles.update).not.toHaveBeenCalled();
    expect(goal.status).toBe(changed === 'status' ? 'created' : 'awaiting_merge');
    expect(goal.notifications?.some((notification) => notification.kind === 'completed')).toBe(false);
  });

  it.each(['open PR', 'closed PR', 'no PR', 'unavailable PR', 'no completion evidence'])(
    'rejects a created goal with %s even when its content is included', async (condition) => {
      goal = { ...goal, status: 'created' };
      if (condition === 'no PR') delete goal.pullRequest;
      if (condition === 'no completion evidence') delete goal.completion;
      if (condition === 'open PR') github.command.mockResolvedValue(prResponse({ state: 'OPEN' }));
      if (condition === 'closed PR') github.command.mockResolvedValue(prResponse({ state: 'CLOSED' }));
      if (condition === 'unavailable PR') github.command.mockRejectedValue(new Error('not authenticated'));
      doubles.contentIncluded.mockResolvedValue(true);
      const before = structuredClone(goal);
      await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow();
      expect(goal).toEqual(before);
      expect(doubles.update).not.toHaveBeenCalled();
    },
  );

  it.each(['paused', 'aborted'] as const)('does not complete a goal that becomes %s during PR lookup', async (executionStatus) => {
    const response = prResponse();
    github.command.mockImplementation(async () => {
      goal = { ...goal, executionStatus };
      return response;
    });
    await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow();
    expect(goal.status).toBe('awaiting_merge');
    expect(goal.executionStatus).toBe(executionStatus);
    expect(goal.notifications?.some((notification) => notification.kind === 'completed')).toBe(false);
  });

  it.each(['approval', 'PR', 'goal branch', 'integration branch'])(
    'rejects a stale PR result after the saved %s changes', async (changed) => {
      const response = prResponse();
      github.command.mockImplementation(async () => {
        if (changed === 'approval') goal = { ...goal, completion: { ...goal.completion!, goalSha: 'd'.repeat(40) } };
        if (changed === 'PR') goal = { ...goal, pullRequest: { number: 1951, url: 'https://github.com/example/project/pull/1951' } };
        if (changed === 'goal branch') goal = { ...goal, branch: 'takt/replacement' };
        if (changed === 'integration branch') goal = { ...goal, integrationBranch: 'develop' };
        return response;
      });
      await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow();
      expect(goal.status).toBe('awaiting_merge');
      expect(goal.notifications?.some((notification) => notification.kind === 'completed')).toBe(false);
    },
  );

  it('does not save completion after cancellation during PR lookup', async () => {
    const controller = new AbortController();
    const before = structuredClone(goal);
    github.command.mockImplementation(async () => {
      controller.abort();
      return prResponse();
    });
    await expect(checkGoalCompletion('/project', goal.id, controller.signal, policy)).rejects.toThrow();
    expect(goal).toEqual(before);
  });

  it('retries a failed completion save without duplicating the completion notification', async () => {
    const before = structuredClone(goal);
    doubles.update.mockRejectedValueOnce(new Error('save failed'));
    await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow('save failed');
    expect(goal).toEqual(before);
    await checkGoalCompletion('/project', goal.id, undefined, policy);
    await checkGoalCompletion('/project', goal.id, undefined, policy);
    expect(goal.status).toBe('completed');
    expect(goal.notifications?.filter((notification) => notification.kind === 'completed')).toHaveLength(1);
  });
});

describe('completion target before PR publication', () => {
  const localSha = 'c'.repeat(40);
  function remoteBranchOutput(code: number, overflow = false) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    return { child: { stdout, stderr }, terminate: vi.fn(), wait: async () => {
      const output = code === 0 ? `${targetSha}\trefs/heads/${goal.integrationBranch}\n` : '';
      stdout.emit('data', overflow ? Buffer.alloc(8 * 1024 * 1024 + 1) : Buffer.from(output));
      return { code, signal: null };
    } };
  }
  beforeEach(() => {
    doubles.gitText.mockResolvedValue('backup\norigin');
    doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? sourceSha : localSha);
    localTargetRefSha = localSha;
    doubles.remoteSha.mockResolvedValue(targetSha);
    doubles.gitProcess.mockImplementation((_command: string, args: string[]) => {
      expect(args.slice(4)).toEqual(['ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${goal.integrationBranch}`]);
      return remoteBranchOutput(0);
    });
  });

  it.each([false, true])('uses local inclusion and the fetched change summary baseline (included: %s)', async (included) => {
    doubles.contentIncluded.mockImplementation(async (_cwd, _source, target) => included && target === localSha);

    const result = await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');

    expect(doubles.contentIncluded).toHaveBeenLastCalledWith('/project', sourceSha, localSha, undefined);
    expect(doubles.diff).toHaveBeenCalledExactlyOnceWith('/project', targetSha, sourceSha, 50, undefined);
    expect(result).toMatchObject({ goal: { status: included ? 'completed' : 'awaiting_merge' } });
    if (included) {
      expect(goal.completion?.targetSha).toBe(localSha);
      expect(result).toMatchObject({ status: 'merged', sha: localSha });
      expect(prepareGoalPullRequest).not.toHaveBeenCalled();
    } else {
      expect(prepareGoalPullRequest).toHaveBeenCalledOnce();
    }
  });

  it.each(['failure', 'cancellation'] as const)('does not save or publish when target fetch ends in %s', async (failure) => {
    const controller = new AbortController();
    const error = new Error(failure);
    doubles.contentIncluded.mockResolvedValue(true);
    doubles.remoteSha.mockImplementation(async () => {
      if (failure === 'cancellation') controller.abort(error);
      throw error;
    });
    const before = structuredClone(goal);

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', controller.signal, policy, 'Check', 'ja'))
      .rejects.toBe(error);

    expect(goal).toEqual(before);
    expect(doubles.diff).not.toHaveBeenCalled();
    expect(doubles.update).not.toHaveBeenCalled();
    expect(prepareGoalPullRequest).not.toHaveBeenCalled();
  });

  it('keeps local completion available when origin is absent and no PR is saved', async () => {
    doubles.gitText.mockResolvedValue('backup');

    await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');

    expect(doubles.remoteSha).not.toHaveBeenCalled();
    expect(doubles.contentIncluded).toHaveBeenCalledExactlyOnceWith('/project', sourceSha, localSha, undefined);
    expect(doubles.diff).toHaveBeenCalledExactlyOnceWith('/project', localSha, sourceSha, 50, undefined);
    expect(goal.status).toBe('awaiting_merge');
  });

  it('uses the local summary baseline when the origin target is absent', async () => {
    doubles.gitProcess.mockImplementation(() => remoteBranchOutput(2));
    doubles.contentIncluded.mockResolvedValue(true);

    await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');

    expect(doubles.remoteSha).not.toHaveBeenCalled();
    expect(doubles.diff).toHaveBeenCalledExactlyOnceWith('/project', localSha, sourceSha, 50, undefined);
    expect(goal).toMatchObject({ status: 'completed', completion: { targetSha: localSha } });
  });

  it.each(['failure', 'overflow', 'cancellation'] as const)('preserves the goal when origin target inspection ends in %s', async (failure) => {
    const before = structuredClone(goal);
    const controller = new AbortController();
    doubles.contentIncluded.mockResolvedValue(true);
    doubles.gitProcess.mockImplementation(() => {
      if (failure === 'cancellation') {
        controller.abort();
        throw controller.signal.reason;
      }
      return remoteBranchOutput(failure === 'failure' ? 128 : 0, failure === 'overflow');
    });

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', controller.signal, policy, 'Check', 'ja'))
      .rejects.toThrow();

    expect(goal).toEqual(before);
    expect(doubles.remoteSha).not.toHaveBeenCalled();
    expect(doubles.diff).not.toHaveBeenCalled();
    expect(doubles.update).not.toHaveBeenCalled();
    expect(prepareGoalPullRequest).not.toHaveBeenCalled();
  });

  it('checks local inclusion without a saved PR before completing a waiting goal', async () => {
    await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
    goal = { ...goal, pullRequest: undefined };
    doubles.remoteSha.mockClear();
    doubles.gitProcess.mockClear();
    doubles.contentIncluded.mockClear().mockImplementation(async (_cwd, _source, target) => target === localSha);

    const result = await checkGoalCompletion('/project', goal.id, undefined, policy);

    expect(result).toMatchObject({ included: true, goal: { status: 'completed', completion: { targetSha: localSha } } });
    expect(doubles.contentIncluded).toHaveBeenCalledExactlyOnceWith('/project', sourceSha, localSha, undefined);
    expect(doubles.remoteSha).not.toHaveBeenCalled();
    expect(doubles.gitProcess).not.toHaveBeenCalled();
  });

  it.each([false, true])('rechecks the local target advanced during save before reopening without a PR (included: %s)', async (included) => {
    await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
    goal = { ...goal, pullRequest: undefined };
    const before = structuredClone(goal);
    const finalTarget = 'd'.repeat(40);
    let currentTarget = localSha;
    const update = doubles.update.getMockImplementation()!;
    doubles.update.mockImplementationOnce(async (id: string, transform: (current: Goal) => Goal) => {
      currentTarget = finalTarget;
      return update(id, transform);
    });
    doubles.contentIncluded.mockResolvedValue(false);
    doubles.remoteSha.mockClear();
    doubles.gitProcess.mockClear();
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => {
      const remoteTarget = args.some((arg) => arg.includes('refs/remotes/origin/'));
      return syncGitResult(args, remoteTarget ? targetSha : currentTarget, included && args.includes(finalTarget));
    });

    if (included) {
      await expect(reopenGoal('/project', goal.id, 'more work', undefined)).rejects.toThrow();
      expect(goal).toEqual(before);
    } else {
      await reopenGoal('/project', goal.id, 'more work', undefined);
      expect(goal).toEqual({ ...before, status: 'created', workLog: [
        ...before.workLog, expect.objectContaining({ summary: 'more work' }),
      ] });
    }
    expect(doubles.contentIncluded).toHaveBeenLastCalledWith('/project', sourceSha, localSha, undefined);
    expect(doubles.remoteSha).not.toHaveBeenCalled();
    expect(doubles.gitProcess).not.toHaveBeenCalled();
    expect(doubles.gitSync).toHaveBeenCalledWith('git', expect.arrayContaining([
      'rev-parse', '--verify', `refs/heads/${goal.integrationBranch}^{commit}`,
    ]), expect.objectContaining({ cwd: '/project' }));
  });
});

it.each(['check', 'complete', 'reopen'] as const)('uses the fetched target for %s when the goal has a saved PR', async (operation) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  doubles.remoteSha.mockResolvedValue(targetSha);
  doubles.contentIncluded.mockImplementation(async (_cwd, _source, target) => target === targetSha);
  doubles.sha.mockResolvedValue(sourceSha);
  if (operation === 'reopen') {
    await expect(reopenGoal('/project', goal.id, 'more work', undefined)).rejects.toThrow();
    expect(goal.status).toBe('awaiting_merge');
  } else {
    if (operation === 'check') await checkGoalCompletion('/project', goal.id, undefined, policy);
    else await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
    expect(goal).toMatchObject({ status: 'completed', completion: { targetSha } });
  }
  expect(doubles.remoteSha).toHaveBeenCalledWith('/project', goal.integrationBranch, undefined);
});

it.each(['check', 'complete', 'reopen'] as const)('preserves the goal when fetching for %s fails', async (operation) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  const error = new Error('fetch failed');
  doubles.remoteSha.mockRejectedValue(error);
  const result = operation === 'check' ? checkGoalCompletion('/project', goal.id, undefined, policy)
    : operation === 'reopen' ? reopenGoal('/project', goal.id, 'more work', undefined)
      : completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  await expect(result).rejects.toBe(error);
  expect(goal).toEqual(before);
});
it('integrates reviewed task work and records it only in the shared work log', async () => {
  doubles.contentIncluded.mockResolvedValue(true);
  expect(await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)).toMatchObject({ status: 'merged', sha: targetSha });
  expect(doubles.merge).toHaveBeenCalledExactlyOnceWith('/project', sourceSha, goal.branch, undefined,
    expect.any(Function), expect.stringMatching(/^refs\/takt\/goal-integration\//u));
  expect(goal.workLog).toEqual([expect.objectContaining({ summary: expect.stringContaining('task') })]);
  expect(goal.notifications).toEqual([expect.objectContaining({ kind: 'progress' })]);
  expect(clones.cleanup).toHaveBeenCalledExactlyOnceWith('/project', 'takt/result', { throwOnError: true });
  expect(doubles.update.mock.invocationCallOrder[0]).toBeLessThan(clones.cleanup.mock.invocationCallOrder[0]!);
});
it('preserves the existing response when Git already contains a reviewed result', async () => {
  doubles.update.mockRejectedValueOnce(new Error('save failed'));
  await expect(integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)).rejects.toThrow();
  expect(clones.cleanup).not.toHaveBeenCalled();
  doubles.included.mockResolvedValue(true);
  expect(await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)).toMatchObject({ status: 'merged' });
  expect(doubles.merge).toHaveBeenCalledOnce();
  expect(doubles.update).toHaveBeenCalledOnce();
  expect(clones.cleanup).toHaveBeenCalledExactlyOnceWith('/project', 'takt/result', { throwOnError: true });
});
it('resumes the same record operation when Git finds inclusion during the merge', async () => {
  const previous = structuredClone(goal);
  doubles.merge.mockResolvedValue({ status: 'included', sha: targetSha });
  doubles.resume.mockImplementationOnce(async (_cwd, _branch, _sha, _ref, _signal, save) => save(vi.fn()));

  const result = await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'en', false);

  expect(result).toMatchObject({ status: 'merged', sha: targetSha, goal, previousGoal: previous });
  expect(doubles.resume).toHaveBeenCalledExactlyOnceWith('/project', goal.branch, targetSha,
    doubles.merge.mock.calls[0]![5], undefined, expect.any(Function));
  expect(goal.workLog).toHaveLength(1);
  expect(goal.notifications).toHaveLength(1);
});
it.each(['changed SHA', 'different goal', 'still running', 'still pending'])('rejects %s before changing Git', async (condition) => {
  if (condition === 'changed SHA') doubles.sha.mockResolvedValue(targetSha);
  else doubles.tasks.mockReturnValue([{ name: 'task', goalId: condition === 'different goal' ? 'other' : goal.id, status: condition === 'still pending' ? 'pending' : 'running', branch: 'takt/result', completion: { branch: 'takt/result' } }]);
  await expect(integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)).rejects.toThrow();
  expect(doubles.merge).not.toHaveBeenCalled(); expect(doubles.update).not.toHaveBeenCalled();
  expect(clones.cleanup).not.toHaveBeenCalled();
});
it.each(['conflict', 'checked_out'] as const)('leaves work unrecorded after a %s merge result', async (status) => {
  doubles.merge.mockResolvedValue({ status, conflicts: ['file'], worktrees: ['/worktree'] });
  expect(await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'en', false)).toMatchObject({ status });
  expect(doubles.update).not.toHaveBeenCalled();
  expect(clones.cleanup).not.toHaveBeenCalled();
});
it.each(['pending', 'running'])('preserves a %s task clone even when its reviewed SHA is already included', async (status) => {
  doubles.included.mockResolvedValue(true);
  doubles.tasks.mockReturnValue([{ name: 'task', goalId: goal.id, status, branch: 'takt/result', completion: { branch: 'takt/result' } }]);

  await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false);

  expect(clones.cleanup).not.toHaveBeenCalled();
  expect(doubles.merge).not.toHaveBeenCalled();
  expect(doubles.update).not.toHaveBeenCalled();
});
it.each([false, true])('preserves the clone and metadata without reading cleanup state when preservation is enabled with already included=%s', async (included) => {
  doubles.included.mockResolvedValue(included);
  doubles.sha.mockResolvedValueOnce(sourceSha).mockResolvedValueOnce(targetSha);

  const result = await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', true);

  expect(result).toMatchObject({ status: 'merged', sha: targetSha });
  expect(result).not.toHaveProperty('cleanupWarning');
  expect(clones.load).not.toHaveBeenCalled();
  expect(clones.cleanup).not.toHaveBeenCalled();
  expect(doubles.merge).toHaveBeenCalledTimes(included ? 0 : 1);
  expect(doubles.tasks()).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'task', status: 'completed' })]));
  expect(goal.workLog).toHaveLength(included ? 0 : 1);
});
it.each([false, true])('returns the merged result and clone cleanup failure with already included=%s', async (included) => {
  doubles.included.mockResolvedValue(included);
  doubles.sha.mockResolvedValueOnce(sourceSha).mockResolvedValueOnce(targetSha);
  clones.cleanup.mockImplementation(() => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); });

  const result = await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false);

  expect(result).toMatchObject({ status: 'merged', sha: targetSha, sourceBranch: 'takt/result', expectedSha: sourceSha,
    targetBranch: goal.branch, cleanupWarning: { path: '/takt-worktrees/task-clone', reason: expect.stringMatching(/permission denied/i) } });
  expect(clones.cleanup).toHaveBeenCalledExactlyOnceWith('/project', 'takt/result', { throwOnError: true });
  expect(goal.workLog).toHaveLength(included ? 0 : 1);
});
it('returns the saved integration when the task lookup for clone cleanup expires', async () => {
  const task = doubles.tasks()[0];
  doubles.tasks.mockReturnValueOnce([task]).mockImplementationOnce(() => {
    throw new DOMException('I/O deadline exceeded', 'TimeoutError');
  });

  const result = await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'en', false);

  expect(result).toMatchObject({
    status: 'merged', goal,
    cleanupWarning: { path: '/takt-worktrees/task-clone', reason: 'I/O deadline exceeded' },
  });
  expect(goal.workLog).toHaveLength(1);
  expect(goal.notifications).toHaveLength(1);
  expect(clones.cleanup).not.toHaveBeenCalled();
});
it('does not clean the task clone when the Git merge throws', async () => {
  const failure = new Error('merge failed');
  doubles.merge.mockRejectedValueOnce(failure);

  await expect(integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)).rejects.toBe(failure);

  expect(clones.cleanup).not.toHaveBeenCalled();
  expect(doubles.update).not.toHaveBeenCalled();
});
it('preserves the clone if the task resumes before integration finishes', async () => {
  const task = doubles.tasks()[0];
  doubles.merge.mockImplementationOnce(async (_cwd, _source, _target, _signal, save) => {
    doubles.tasks.mockReturnValue([{ ...task, status: 'running' }]);
    return { status: 'merged', sha: targetSha, saved: await save(targetSha, vi.fn(), vi.fn()) };
  });

  expect(await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)).toMatchObject({ status: 'merged' });

  expect(clones.cleanup).not.toHaveBeenCalled();
});
it('waits for the target branch to contain the saved goal SHA before completing', async () => {
  goal = { ...goal, questions: completionInquiries() };
  const originalQuestions = structuredClone(goal.questions!);
  expect(await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja')).toMatchObject({ status: 'awaiting_merge' });
  expect(goal.status).toBe('awaiting_merge'); expect(doubles.merge).not.toHaveBeenCalled();
  expect(goal.questions).toEqual(originalQuestions);
  const waiting = structuredClone(goal);
  doubles.update.mockClear();
  expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toMatchObject({ included: false });
  expect(goal).toEqual(waiting);
  expect(doubles.update).not.toHaveBeenCalled();
  doubles.contentIncluded.mockResolvedValue(true); doubles.sha.mockResolvedValue(targetSha);
  expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toMatchObject({ included: true, targetSha });
  expect(goal).toMatchObject({ status: 'completed', completion: { goalSha: sourceSha, targetSha } });
  expect(goal.notifications).toEqual([
    expect.objectContaining({ kind: 'awaiting_merge' }), expect.objectContaining({ kind: 'completed', body: 'evidence' }),
  ]);
  expect(doubles.contentIncluded).toHaveBeenLastCalledWith('/project', sourceSha, targetSha, undefined);
  expect(goal.questions).toEqual([
    ...originalQuestions.slice(0, 3).map((question) => ({ ...question, status: 'withdrawn',
      withdrawalReason: completionReason, withdrawnAt: now })),
    ...originalQuestions.slice(3),
  ]);
});
it('recognizes included content without ancestry in a checked-out target without changing Git', async () => {
  doubles.contentIncluded.mockResolvedValue(true);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? sourceSha : targetSha);
  localTargetRefSha = targetSha;
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  expect(goal).toMatchObject({ status: 'completed', completion: { goalSha: sourceSha, targetSha } });
  expect(goal.notifications).toEqual([expect.objectContaining({ kind: 'completed', body: 'evidence' })]);
  expect(doubles.merge).not.toHaveBeenCalled();
  expect(doubles.worktrees).not.toHaveBeenCalled();
});

it.each([
  'loss of inclusion', 'target lookup failure', 'changed goal tip',
] as const)('preserves the goal after %s during the agreement lock wait', async (condition) => {
  const movedTarget = 'd'.repeat(40);
  const before = structuredClone(goal);
  doubles.contentIncluded.mockImplementation(async (_cwd: string, _source: string, target: string) => target === targetSha);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? sourceSha : targetSha);
  agreement.lock.mockImplementationOnce(async (_cwd, _id, _signal, action) => {
    doubles.sha.mockImplementation(async (_cwd: string, branch: string) => {
      if (branch === goal.branch) return condition === 'changed goal tip' ? movedTarget : sourceSha;
      if (condition === 'target lookup failure') throw new Error('target lookup failed');
      return movedTarget;
    });
    return action((write: () => unknown) => write());
  });

  await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'en')).rejects.toThrow();
  if (condition === 'loss of inclusion') {
    expect(doubles.contentIncluded).toHaveBeenLastCalledWith('/project', sourceSha, movedTarget, undefined);
  }
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
  expect(prepareGoalPullRequest).not.toHaveBeenCalled();
});

it('preserves a replacement PR saved while included completion waits to write', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'en');
  doubles.remoteSha.mockResolvedValue(targetSha);
  doubles.contentIncluded.mockResolvedValue(true);
  const changed = { ...goal, pullRequest: { number: 1951, url: 'https://example.test/pr/1951' } };
  const update = doubles.update.getMockImplementation()!;
  doubles.update.mockImplementationOnce((...args) => {
    goal = changed;
    return update(...args);
  });

  await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'en'))
    .rejects.toThrow('Goal completion target changed before saving');
  expect(goal).toEqual(changed);
});
it.each([
  ['agreement version', { acceptanceCriteriaVersion: 2 }],
  ['goal status', { status: 'created' }],
  ['approved SHA', { completion: { goalSha: 'c'.repeat(40) } }],
  ['PR number', { pullRequest: { number: 2, url: 'https://example.test/pr/1' } }],
  ['PR URL', { pullRequest: { number: 1, url: 'https://example.test/pr/2' } }],
] as const)('preserves a changed %s after waiting for the agreement lock', async (_condition, change) => {
  const completion = {
    goalBranch: goal.branch, goalSha: sourceSha, targetBranch: goal.integrationBranch,
    summary: 'Previous evidence', instructions: [], changeSummary: await doubles.diff(),
  };
  goal = {
    ...goal, status: 'awaiting_merge', pullRequest: { number: 1, url: 'https://example.test/pr/1' },
    completion,
  };
  doubles.contentIncluded.mockResolvedValue(true);
  doubles.remoteSha.mockResolvedValue(targetSha);
  const updated = {
    ...goal, ...change, completion: { ...completion, ...('completion' in change ? change.completion : {}) },
  };
  agreement.lock.mockImplementationOnce(async (_cwd, _id, _signal, action) => {
    goal = updated;
    return action((write: () => unknown) => write());
  });

  await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'en')).rejects.toThrow();
  expect(goal).toEqual(updated);
  expect(doubles.update).not.toHaveBeenCalled();
  expect(prepareGoalPullRequest).not.toHaveBeenCalled();
});
it.each([
  { replaceApproval: false, includedOnRetry: false },
  { replaceApproval: true, includedOnRetry: false },
  { replaceApproval: true, includedOnRetry: true },
])('checks completion with approval replacement=$replaceApproval and retry inclusion=$includedOnRetry', async ({ replaceApproval, includedOnRetry }) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const updatedSha = 'c'.repeat(40);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? updatedSha : targetSha);
  doubles.contentIncluded.mockClear();
  let finishCheck!: (included: boolean) => void;
  let checkStarted!: () => void;
  const checking = new Promise<void>((resolve) => { checkStarted = resolve; });
  doubles.contentIncluded.mockImplementationOnce(() => {
    checkStarted();
    return new Promise<boolean>((resolve) => { finishCheck = resolve; });
  });

  const completing = checkGoalCompletion('/project', goal.id, undefined, policy);
  await Promise.race([checking, completing]);
  expect(doubles.contentIncluded).toHaveBeenCalledExactlyOnceWith('/project', sourceSha, targetSha, undefined);
  if (replaceApproval) {
    await completeGoal('/project', goal.id, updatedSha, 'updated evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  }
  const before = structuredClone(goal);
  expect(before).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: replaceApproval ? updatedSha : sourceSha } });
  finishCheck(true);

  if (!replaceApproval) {
    expect(await completing).toMatchObject({ included: true, targetSha, goal: { status: 'completed' } });
    expect(goal.completion).toEqual({ ...before.completion, targetBranch: before.integrationBranch, targetSha });
    expect(goal.notifications).toEqual([...before.notifications!, expect.objectContaining({ kind: 'completed', body: 'evidence' })]);
    return;
  }
  await expect(completing).rejects.toThrow();
  expect(goal).toEqual(before);
  doubles.contentIncluded.mockClear();
  doubles.contentIncluded.mockResolvedValue(includedOnRetry);

  const retried = await checkGoalCompletion('/project', goal.id, undefined, policy);

  expect(doubles.contentIncluded).toHaveBeenCalledExactlyOnceWith('/project', updatedSha, targetSha, undefined);
  expect(retried).toMatchObject({ included: includedOnRetry });
  if (includedOnRetry) {
    expect(retried).toMatchObject({ targetSha, goal: { status: 'completed', completion: { goalSha: updatedSha, targetSha } } });
    expect(goal.completion).toEqual({ ...before.completion, targetBranch: before.integrationBranch, targetSha });
    expect(goal.notifications).toEqual([...before.notifications!, expect.objectContaining({ kind: 'completed', body: 'updated evidence' })]);
  } else {
    expect(goal).toEqual(before);
  }
});

it.each([
  { path: 'included', completedReplacement: false },
  { path: 'auto', completedReplacement: false },
  { path: 'approve', completedReplacement: false },
  { path: 'checked_out', completedReplacement: false },
  { path: 'approve', completedReplacement: true },
  { path: 'repeat', completedReplacement: false },
  { path: 'check_false', completedReplacement: false },
].flatMap((scenario) => [false, true].map((replaceApproval) => ({ ...scenario, replaceApproval }))))(
  'protects $path with replacement=$replaceApproval and completed replacement=$completedReplacement',
  async ({ path, replaceApproval, completedReplacement }) => {
    if (path === 'repeat' || path === 'check_false') {
      await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
    }
    doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? sourceSha : targetSha);
    localTargetRefSha = targetSha;
    doubles.contentIncluded.mockResolvedValue(path === 'included');
    doubles.contentIncluded.mockClear();
    doubles.update.mockClear();
    let release!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const starting = new Promise<void>((resolve) => { started = resolve; });
    if (path === 'auto' || path === 'checked_out' || path === 'approve') {
      doubles.worktrees.mockImplementationOnce(async () => {
        started();
        await waiting;
        return ['/target-worktree'];
      });
    } else {
      doubles.contentIncluded.mockImplementationOnce(async () => {
        started();
        await waiting;
        return path === 'included';
      });
    }
    const pending = path === 'check_false' ? checkGoalCompletion('/project', goal.id, undefined, policy)
      : completeGoal('/project', goal.id, sourceSha, 'evidence',
        path === 'auto' || path === 'checked_out' ? 'auto' : 'approve', undefined, policy, 'Check the result', 'ja');
    await Promise.race([starting, pending]);
    expect(doubles.contentIncluded).toHaveBeenCalledExactlyOnceWith('/project', sourceSha, targetSha, undefined);
    if (replaceApproval) {
      const updatedSha = 'c'.repeat(40);
      doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? updatedSha : targetSha);
      sourceRefSha = updatedSha;
      doubles.contentIncluded.mockResolvedValue(completedReplacement);
      await completeGoal('/project', goal.id, updatedSha, 'updated evidence', 'approve', undefined, policy, 'Check the result', 'ja');
      expect(goal).toMatchObject({ status: completedReplacement ? 'completed' : 'awaiting_merge', completion: {
        goalSha: updatedSha, ...(completedReplacement ? { targetSha } : {}),
      } });
    }
    const before = structuredClone(goal);
    doubles.update.mockClear();
    release();
    if (replaceApproval) {
      await expect(pending).rejects.toThrow();
      expect(goal).toEqual(before);
      return;
    }
    const result = await pending;
    if (path === 'repeat' || path === 'check_false') {
      expect(result).toEqual(path === 'repeat' ? { status: before.status, completion: before.completion, goal: before }
        : { included: false, goal: before });
      expect(goal).toEqual(before);
      if (path === 'repeat') expect(doubles.update).toHaveBeenCalledOnce();
      else expect(doubles.update).not.toHaveBeenCalled();
    } else {
      const completed = path === 'included';
      expect(result).toMatchObject({ status: completed ? 'merged' : 'awaiting_merge', goal });
      expect(goal).toMatchObject({ status: completed ? 'completed' : 'awaiting_merge', completion: {
        goalSha: sourceSha, ...(completed ? { targetSha } : { worktrees: ['/target-worktree'] }),
      } });
      expect(goal.notifications).toEqual([expect.objectContaining({ kind: completed ? 'completed' : 'awaiting_merge' })]);
    }
  },
);

it.each(['repeat', 'check_false'] as const)('returns the applicable completion evidence on %s', async (path) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  doubles.contentIncluded.mockImplementationOnce(async () => {
    goal = { ...goal, completion: { ...goal.completion!, summary: 'latest evidence' } };
    return false;
  });
  doubles.update.mockClear();

  const result = path === 'repeat' ? await completeGoal('/project', goal.id, sourceSha, 'repeated', 'approve', undefined, policy, 'Check the result', 'ja')
    : await checkGoalCompletion('/project', goal.id, undefined, policy);

  expect(result).toEqual(path === 'repeat' ? { status: goal.status, completion: goal.completion, goal }
    : { included: false, goal });
  if (path === 'repeat') {
    expect(goal.completion?.summary).toBe('repeated');
    expect(doubles.update).toHaveBeenCalledOnce();
  } else {
    expect(goal.completion?.summary).toBe('latest evidence');
    expect(doubles.update).not.toHaveBeenCalled();
  }
});

it.each(['awaiting_merge', 'reopened'] as const)('accepts a newly reviewed SHA after %s without a concurrent approval change', async (initial) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  if (initial === 'reopened') await reopenGoal('/project', goal.id, 'more work', undefined);
  expect(goal).toMatchObject({ status: initial === 'reopened' ? 'created' : 'awaiting_merge', completion: { goalSha: sourceSha } });
  const updatedSha = 'c'.repeat(40);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? updatedSha : targetSha);

  expect(await completeGoal('/project', goal.id, updatedSha, 'updated evidence', 'approve', undefined, policy, 'Check the result', 'ja')).toMatchObject({
    status: 'awaiting_merge', completion: { goalSha: updatedSha, summary: 'updated evidence' }, goal,
  });
  expect(goal.completion?.goalSha).toBe(updatedSha);
});

it('uses the latest evidence when saving completion for the same approval', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  doubles.contentIncluded.mockResolvedValue(true);
  const update = doubles.update.getMockImplementation()!;
  doubles.update.mockImplementationOnce(async (id: string, transform: (current: Goal) => Goal) => {
    goal = { ...goal, completion: { ...goal.completion!, summary: 'latest evidence' } };
    return update(id, transform);
  });

  expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toMatchObject({
    included: true, goal: { status: 'completed', completion: { goalSha: sourceSha, summary: 'latest evidence' } },
  });
  expect(goal.notifications?.at(-1)).toMatchObject({ kind: 'completed', body: 'latest evidence' });
});

it.each(['created', 'completed'] as const)('rejects a completion check when the saved status becomes %s', async (status) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  doubles.contentIncluded.mockResolvedValue(true);
  const update = doubles.update.getMockImplementation()!;
  const before = { ...structuredClone(goal), status, completion: { ...goal.completion!, ...(status === 'completed' ? { targetSha } : {}) } };
  doubles.update.mockImplementationOnce(async (id: string, transform: (current: Goal) => Goal) => {
    goal = structuredClone(before);
    return update(id, transform);
  });

  await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow();
  expect(goal).toEqual(before);
});
it('publishes and reuses a PR for auto completion without merging locally', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'auto', undefined, policy, 'Check the result', 'ja');
  expect(goal).toMatchObject({ status: 'awaiting_merge', pullRequest: { number: 1950 } });
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'auto', undefined, policy, 'Check the result', 'ja');
  expect(doubles.merge).not.toHaveBeenCalled();
  expect(prepareGoalPullRequest).toHaveBeenCalledTimes(2);
});
it.each(['Check the updated result', undefined])('refreshes same-SHA completion evidence with checks %s without duplicating notifications', async (checks) => {
  goal = { ...goal, questions: completionInquiries() };
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  const changes = { filesChanged: 2, additions: 3, deletions: 1,
    files: [{ path: 'updated.ts', additions: 3, deletions: 1 }], truncated: false, totalsTruncated: false };
  doubles.diff.mockResolvedValueOnce(changes);
  const result = await completeGoal('/project', goal.id, sourceSha, 'Additional tests passed', 'approve', undefined, policy, checks, 'ja');
  const expectedChecks = checks ?? 'Check the result';
  expect(goal).toMatchObject({ status: 'awaiting_merge', pullRequest: before.pullRequest,
    completion: { goalSha: sourceSha, summary: 'Additional tests passed', changeSummary: changes, humanChecks: expectedChecks } });
  expect(result).toMatchObject({ completion: goal.completion, goal });
  expect(prepareGoalPullRequest).toHaveBeenLastCalledWith('/project', before,
    expect.objectContaining({ summary: 'Additional tests passed', changeSummary: changes, humanChecks: expectedChecks }),
    expectedChecks, 'ja', undefined, expect.any(Function));
  expect(goal.questions).toEqual(before.questions);
  expect(goal.notifications).toEqual(before.notifications);
  expect(doubles.diff).toHaveBeenCalledTimes(2);
});

it.each(['auto', 'approve'] as const)('rechecks the pause state before saving %s PR publication', async (mode) => {
  const before = structuredClone(goal);
  vi.mocked(prepareGoalPullRequest).mockImplementationOnce(async () => {
    goal = { ...goal, executionStatus: 'paused' };
    return { number: 1950, url: 'https://github.com/example/project/pull/1950' };
  });
  await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', mode, undefined, policy, 'Check', 'ja')).rejects.toThrow();
  expect(goal).toEqual({ ...before, executionStatus: 'paused' });
  expect(doubles.merge).not.toHaveBeenCalled();
});

it.each(['auto merge', 'included content', 'completion check'] as const)(
  'closes only pending inquiries in one saved completion via %s', async (path) => {
    goal = { ...goal, questions: completionInquiries() };
    if (path === 'completion check') await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
    const before = structuredClone(goal);
    doubles.update.mockClear();
    doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? sourceSha : targetSha);
    localTargetRefSha = targetSha;
    doubles.contentIncluded.mockResolvedValue(true);

    const result = path === 'completion check' ? await checkGoalCompletion('/project', goal.id, undefined, policy)
      : await completeGoal('/project', goal.id, sourceSha, 'evidence', path === 'auto merge' ? 'auto' : 'approve', undefined, policy, 'Check the result', 'ja');

    expect(result).toMatchObject({ goal: { id: before.id, status: 'completed', completion: { targetSha } } });
    expect(doubles.update).toHaveBeenCalledOnce();
    expect(goal.questions?.slice(3)).toEqual(before.questions?.slice(3));
    expect(standalone.construct).not.toHaveBeenCalled();
    expect(standalone.create).not.toHaveBeenCalled();
    expect(standalone.answer).not.toHaveBeenCalled();
    expect(standalone.withdraw).not.toHaveBeenCalled();
    expect(goal.questions).toEqual([
      ...before.questions!.slice(0, 3).map((question) => ({ ...question, status: 'withdrawn',
        withdrawalReason: completionReason, withdrawnAt: now })),
      ...before.questions!.slice(3),
    ]);
    expect(result.goal).toEqual(goal);
  },
);

it.each(['completeGoal', 'checkGoalCompletion'] as const)(
  'closes pending inquiries even when completion notifications are disabled in %s', async (path) => {
    goal = { ...goal, questions: completionInquiries() };
    const quietPolicy = { ...policy, completed: false };
    if (path === 'checkGoalCompletion') await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, quietPolicy, 'Check the result', 'ja');
    const before = structuredClone(goal);
    doubles.update.mockClear(); doubles.contentIncluded.mockResolvedValue(true);

    const result = path === 'checkGoalCompletion' ? await checkGoalCompletion('/project', goal.id, undefined, quietPolicy)
      : await completeGoal('/project', goal.id, sourceSha, 'evidence', 'auto', undefined, quietPolicy, 'Check the result', 'ja');

    expect(goal.status).toBe('completed');
    expect(goal.notifications).toEqual(before.notifications);
    expect(doubles.update).toHaveBeenCalledOnce();
    expect(goal.questions?.slice(0, 3)).toEqual(before.questions!.slice(0, 3).map((question) => ({
      ...question, status: 'withdrawn', withdrawalReason: completionReason, withdrawnAt: now,
    })));
    expect(result.goal).toEqual(goal);
  },
);

it.each(['completeGoal', 'checkGoalCompletion'] as const)(
  'closes newly added inquiries and preserves the latest answers at the update boundary in %s', async (path) => {
    goal = { ...goal, questions: completionInquiries() };
    if (path === 'checkGoalCompletion') await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
    doubles.contentIncluded.mockResolvedValue(true); doubles.update.mockClear();
    const answered: GoalQuestion = { ...goal.questions![0]!, status: 'answered',
      answer: { answeredBy: 'human' as const, text: '続行', source: 'tui', answeredAt: now } };
    const added = pendingInquiry('650e8400-e29b-41d4-a716-446655440006', 'operation_request');
    const update = doubles.update.getMockImplementation()!;
    doubles.update.mockImplementationOnce(async (id: string, transform: (current: Goal) => Goal) => {
      goal = { ...goal, questions: [answered, ...goal.questions!.slice(1), added] };
      return update(id, transform);
    });

    const result = path === 'checkGoalCompletion' ? await checkGoalCompletion('/project', goal.id, undefined, policy)
      : await completeGoal('/project', goal.id, sourceSha, 'evidence', 'auto', undefined, policy, 'Check the result', 'ja');

    expect(goal.status).toBe('completed');
    expect(goal.questions?.[0]).toEqual(answered);
    expect(goal.questions?.at(-1)).toEqual({ ...added, status: 'withdrawn',
      withdrawalReason: completionReason, withdrawnAt: now });
    expect(doubles.update).toHaveBeenCalledOnce();
    expect(result.goal).toEqual(goal);
  },
);

it.each(['completeGoal', 'checkGoalCompletion'] as const)(
  'keeps inquiries unchanged after a failed completion save and closes them on retry in %s', async (path) => {
    goal = { ...goal, questions: completionInquiries() };
    if (path === 'checkGoalCompletion') await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
    const before = structuredClone(goal);
    doubles.contentIncluded.mockResolvedValue(true); doubles.update.mockClear();
    doubles.update.mockImplementationOnce(async (_id: string, transform: (current: Goal) => Goal) => {
      transform(goal);
      throw new Error('save failed');
    });
    const complete = () => path === 'checkGoalCompletion' ? checkGoalCompletion('/project', goal.id, undefined, policy)
      : completeGoal('/project', goal.id, sourceSha, 'evidence', 'auto', undefined, policy, 'Check the result', 'ja');

    await expect(complete()).rejects.toThrow('save failed');
    expect(goal).toEqual(before);
    doubles.update.mockClear();
    const result = await complete();

    expect(goal.status).toBe('completed');
    expect(doubles.update).toHaveBeenCalledOnce();
    expect(goal.questions).toEqual([
      ...before.questions!.slice(0, 3).map((question) => ({ ...question, status: 'withdrawn',
        withdrawalReason: completionReason, withdrawnAt: now })),
      ...before.questions!.slice(3),
    ]);
    expect(result.goal).toEqual(goal);
  },
);

it.each(['approve', 'checked_out'] as const)('preserves every inquiry when completion waits for %s', async (path) => {
  goal = { ...goal, questions: completionInquiries() };
  const before = structuredClone(goal.questions);
  if (path === 'checked_out') doubles.merge.mockResolvedValue({ status: 'checked_out', worktrees: ['/target-worktree'] });

  const result = await completeGoal('/project', goal.id, sourceSha, 'evidence', path === 'approve' ? 'approve' : 'auto', undefined, policy, 'Check the result', 'ja');

  expect(goal.status).toBe('awaiting_merge');
  expect(goal.questions).toEqual(before);
  expect(result.goal).toEqual(goal);
});

it('preserves inquiries and publishes a PR without attempting a conflicting local merge in auto mode', async () => {
  goal = { ...goal, questions: completionInquiries() };
  const questions = structuredClone(goal.questions);
  doubles.merge.mockResolvedValue({ status: 'conflict', conflicts: ['file'] });
  expect(await completeGoal('/project', goal.id, sourceSha, 'evidence', 'auto', undefined, policy, 'Check', 'ja'))
    .toMatchObject({ status: 'awaiting_merge' });
  expect(goal.questions).toEqual(questions);
  expect(doubles.merge).not.toHaveBeenCalled();
  expect(prepareGoalPullRequest).toHaveBeenCalledOnce();
});

it('lets the manager integrate reviewed useful work from a failed task', async () => {
  doubles.tasks.mockReturnValue([{ name: 'task', goalId: goal.id, goalPurpose: '確認済みの途中成果', status: 'failed', branch: 'takt/result', completion: { success: false, branch: 'takt/result' } }]);
  expect(await integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)).toMatchObject({ status: 'merged' });
  expect(doubles.merge).toHaveBeenCalledOnce();
  expect(clones.cleanup).toHaveBeenCalledExactlyOnceWith('/project', 'takt/result', { throwOnError: true });
});

it.each(['  追加の修正が必要  ', '理'.repeat(128 * 1024)])('reopens waiting work while preserving evidence and the complete reason', async (reason) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  doubles.sha.mockResolvedValue(targetSha);
  const result = await reopenGoal('/project', goal.id, reason, undefined);
  expect(goal.status).toBe('created');
  expect(goal.completion).toEqual(before.completion);
  expect(goal.notifications).toEqual(before.notifications);
  expect(goal.workLog).toEqual([...before.workLog, expect.objectContaining({ summary: reason, id: result.workLogEntryId })]);
  expect(result).toEqual({ goal, workLogEntryId: goal.workLog.at(-1)!.id });
  expect(doubles.contentIncluded).toHaveBeenLastCalledWith('/project', sourceSha, targetSha, undefined);
  expect(doubles.sha).toHaveBeenLastCalledWith('/project', goal.integrationBranch, undefined);
});

it.each(['created', 'completed'] as const)('rejects reopening a %s goal without saving', async (status) => {
  if (status === 'completed') doubles.contentIncluded.mockResolvedValue(true);
  if (status === 'completed') await completeGoal('/project', goal.id, sourceSha, 'evidence', 'auto', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  doubles.update.mockClear();
  await expect(reopenGoal('/project', goal.id, '追加の修正', undefined)).rejects.toThrow();
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
});

it.each([sourceSha, 'c'.repeat(40)])('rejects an included approval SHA and explains correction when the tip is %s', async (goalTip) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? goalTip : targetSha);
  doubles.contentIncluded.mockResolvedValue(true);
  doubles.update.mockClear();
  const reopening = reopenGoal('/project', goal.id, '追加の修正', undefined);
  for (const input of correctionInputs) {
    await expect(reopening).rejects.toThrow(input);
  }
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
});

it('propagates Git failures without reopening or saving a reason', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  doubles.contentIncluded.mockRejectedValue(new Error('Git failed'));
  doubles.update.mockClear();
  await expect(reopenGoal('/project', goal.id, '追加の修正', undefined)).rejects.toThrow('Git failed');
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
});

it('rechecks the saved status before applying the reopen update', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  doubles.contentIncluded.mockImplementation(async () => { goal = { ...goal, status: 'completed', completion: { ...goal.completion!, targetSha } }; return false; });
  const before = structuredClone(goal);
  await expect(reopenGoal('/project', goal.id, '追加の修正', undefined)).rejects.toThrow();
  expect(goal).toEqual({ ...before, status: 'completed', completion: { ...before.completion!, targetSha } });
});

it('rechecks the saved integration branch before applying the reopen update', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  doubles.contentIncluded.mockImplementation(async () => { goal = { ...goal, integrationBranch: 'release' }; return false; });
  const before = structuredClone(goal);
  await expect(reopenGoal('/project', goal.id, '追加の修正', undefined))
    .rejects.toThrow('Goal integration branch changed during the reopen check');
  expect(goal).toEqual({ ...before, integrationBranch: 'release' });
});

it.each([
  { updatedSha: sourceSha, includedOnRetry: false },
  { updatedSha: 'c'.repeat(40), includedOnRetry: false },
  { updatedSha: 'c'.repeat(40), includedOnRetry: true },
])('checks the saved approval $updatedSha before reopening and uses inclusion=$includedOnRetry on retry', async ({ updatedSha, includedOnRetry }) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? updatedSha : targetSha);
  doubles.contentIncluded.mockClear();
  let finishCheck!: (included: boolean) => void;
  let checkStarted!: () => void;
  const checking = new Promise<void>((resolve) => { checkStarted = resolve; });
  doubles.contentIncluded.mockImplementationOnce(() => {
    checkStarted();
    return new Promise<boolean>((resolve) => { finishCheck = resolve; });
  });
  const reason = '追加の修正';
  const reopening = reopenGoal('/project', goal.id, reason, undefined);
  await Promise.race([checking, reopening]);
  expect(doubles.contentIncluded).toHaveBeenCalledExactlyOnceWith('/project', sourceSha, targetSha, undefined);
  await completeGoal('/project', goal.id, updatedSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  expect(before).toMatchObject({ status: 'awaiting_merge', executionStatus: 'active', completion: { goalSha: updatedSha } });
  finishCheck(false);

  if (updatedSha === sourceSha) {
    await reopening;
  } else {
    await expect(reopening).rejects.toThrow('takt_check_goal_completion');
    expect(goal).toEqual(before);
    doubles.contentIncluded.mockResolvedValue(includedOnRetry);
    if (includedOnRetry) {
      await expect(reopenGoal('/project', goal.id, reason, undefined)).rejects.toThrow('takt_check_goal_completion');
      expect(goal).toEqual(before);
      expect(doubles.contentIncluded).toHaveBeenLastCalledWith('/project', updatedSha, targetSha, undefined);
      return;
    }
    await reopenGoal('/project', goal.id, reason, undefined);
  }

  expect(doubles.contentIncluded).toHaveBeenLastCalledWith('/project', updatedSha, targetSha, undefined);
  expect(goal).toEqual({ ...before, status: 'created', workLog: [
    ...before.workLog, expect.objectContaining({ summary: reason }),
  ] });
});

it('does not save a reopen after cancellation during the containment check', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  const controller = new AbortController();
  doubles.contentIncluded.mockImplementation(async () => { controller.abort(); return false; });
  doubles.update.mockClear();
  await expect(reopenGoal('/project', goal.id, '追加の修正', controller.signal)).rejects.toThrow();
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
});

it.each([
  { finalTarget: targetSha, included: false, goalTip: sourceSha },
  { finalTarget: 'c'.repeat(40), included: true, goalTip: sourceSha },
  { finalTarget: 'c'.repeat(40), included: true, goalTip: 'd'.repeat(40) },
  { finalTarget: 'd'.repeat(40), included: false, goalTip: sourceSha },
])('checks target $finalTarget at save time with tip $goalTip and rejects only included approvals', async ({ finalTarget, included, goalTip }) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
  const before = structuredClone(goal);
  const reason = '追加の修正';
  let currentTarget = targetSha;
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? goalTip : currentTarget);
  doubles.contentIncluded.mockClear();
  let finishCheck!: (included: boolean) => void;
  let checkStarted!: () => void;
  const checking = new Promise<void>((resolve) => { checkStarted = resolve; });
  doubles.contentIncluded.mockImplementationOnce(() => {
    checkStarted();
    return new Promise<boolean>((resolve) => { finishCheck = resolve; });
  });
  const update = doubles.update.getMockImplementation()!;
  doubles.update.mockImplementationOnce(async (id: string, transform: (current: Goal) => Goal) => {
    currentTarget = finalTarget;
    return update(id, transform);
  });
  doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, currentTarget, included));

  const reopening = reopenGoal('/project', goal.id, reason, undefined);
  await Promise.race([checking, reopening]);
  expect(doubles.contentIncluded).toHaveBeenCalledExactlyOnceWith('/project', sourceSha, targetSha, undefined);
  finishCheck(false);
  if (included) {
    for (const input of correctionInputs) {
      await expect(reopening).rejects.toThrow(input);
    }
    expect(goal).toEqual(before);
  } else {
    const result = await reopening;
    expect(goal).toEqual({ ...before, status: 'created', workLog: [
      ...before.workLog, expect.objectContaining({ summary: reason, id: result.workLogEntryId }),
    ] });
  }
  expect(doubles.gitSync).toHaveBeenCalledWith('git', expect.arrayContaining([
    'rev-parse', '--verify', `refs/remotes/origin/${goal.integrationBranch}^{commit}`,
  ]), expect.objectContaining({ cwd: '/project' }));
  expect(doubles.gitSync).toHaveBeenCalledWith('git', expect.arrayContaining([
    'merge-base', '--is-ancestor', sourceSha, finalTarget,
  ]), expect.objectContaining({ cwd: '/project' }));
});

it.each(['environment', 'spawn', 'rev-parse exit', 'merge-base exit', 'signal', 'missing status', 'incomplete SHA', 'buffer limit', 'merge-tree exit'])(
  'preserves the saved goal when the final Git check fails: %s', async (failure) => {
    await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
    const before = structuredClone(goal);
    if (failure === 'environment') doubles.environment.mockRejectedValueOnce(new Error('Git config failed'));
    else {
      const git = doubles.gitSync.getMockImplementation()!;
      doubles.gitSync.mockImplementation((command: string, args: string[]) => {
        const result = git(command, args);
        if (failure === 'merge-base exit' && args.includes('rev-parse')) return result;
        if (failure === 'merge-tree exit' && !args.includes('merge-tree')) return result;
        if (failure === 'spawn' || failure === 'buffer limit') return { ...result, status: null,
          error: Object.assign(new Error(failure), { code: failure === 'spawn' ? 'ENOENT' : 'ENOBUFS' }) };
        if (failure === 'signal') return { ...result, status: null, signal: 'SIGTERM' };
        if (failure === 'missing status') return { ...result, status: null };
        if (failure === 'incomplete SHA') return { ...result, stdout: Buffer.from(sourceSha.slice(0, 20)) };
        return { ...result, status: 128, stderr: Buffer.from('fatal: Git check failed') };
      });
    }
    await expect(reopenGoal('/project', goal.id, '追加の修正', undefined)).rejects.toThrow();
    expect(goal).toEqual(before);
  },
);

it.each(['before final check', 'after final check'])(
  'preserves the saved goal on cancellation %s', async (timing) => {
    await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja');
    const before = structuredClone(goal);
    const controller = new AbortController();
    if (timing === 'before final check') {
      const update = doubles.update.getMockImplementation()!;
      doubles.update.mockImplementationOnce(async (id: string, transform: (current: Goal) => Goal) => {
        controller.abort();
        return update(id, transform);
      });
    } else {
      const git = doubles.gitSync.getMockImplementation()!;
      doubles.gitSync.mockImplementation((command: string, args: string[]) => {
        const result = git(command, args);
        if (args.includes('merge-base')) controller.abort();
        return result;
      });
    }
    await expect(reopenGoal('/project', goal.id, '追加の修正', controller.signal)).rejects.toThrow();
    expect(goal).toEqual(before);
    if (timing === 'before final check') expect(doubles.gitSync).not.toHaveBeenCalled();
  },
);

it('saves PR finishing and evidence correction tool inputs with the approved goal', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');

  const instructions = goal.completion!.instructions;
  const merge = instructions.find((text) => text.includes('takt_merge_goal_pr'));
  expect(merge).toMatch(/\buntil:\s*prepare\b/);
  expect(merge).toMatch(/\buntil:\s*merge\b/);
  for (const input of ['merge.prepare_workflow', 'merge.workflow']) {
    expect(merge).toContain(input);
  }
  expect(instructions.some((text) => correctionInputs.every((input) => text.includes(input)))).toBe(true);
});

it.each(['configured', 'missing'] as const)('rejects a retry without saved or supplied human checks before publication with a %s origin', async (origin) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  delete goal.pullRequest;
  delete goal.completion!.humanChecks;
  const before = structuredClone(goal);
  const actual = await vi.importActual<typeof import('../infra/goals/pull-request.js')>('../infra/goals/pull-request.js');
  vi.mocked(prepareGoalPullRequest).mockClear().mockImplementation(actual.prepareGoalPullRequest);
  if (origin === 'configured') {
    publication.git.mockResolvedValue({ output: Buffer.from('https://github.com/example/project.git\n'), code: 0, truncated: false });
  } else {
    publication.git.mockRejectedValue(new Error('No such remote origin'));
  }
  doubles.update.mockClear();
  vi.mocked(saveManagerEvent).mockClear();

  await expect(completeGoal('/project', goal.id, sourceSha, 'new evidence', 'approve', undefined, policy, undefined, 'ja'))
    .rejects.toThrow(/humanChecks.*(?:provide|supply).*takt_complete_goal/i);

  expect(goal).toEqual(before);
  expect(goal.pullRequest).toBeUndefined();
  expect(prepareGoalPullRequest).not.toHaveBeenCalled();
  expect(publication.git).not.toHaveBeenCalled();
  expect(publication.create).not.toHaveBeenCalled();
  expect(doubles.update).not.toHaveBeenCalled();
  expect(saveManagerEvent).not.toHaveBeenCalled();
});

it('saves PR recovery instructions and the failure reason when a PR is unavailable, then recovers on retry', async () => {
  vi.mocked(prepareGoalPullRequest).mockRejectedValueOnce(new GoalPullRequestUnavailableError('origin unavailable'));
  const result = await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  expect(result).toMatchObject({ status: 'awaiting_merge', goal });
  expect(goal.pullRequest).toBeUndefined();
  expect(goal.completion?.goalSha).toBe(sourceSha);
  expect(goal.workLog.at(-1)?.summary).toContain('origin unavailable');
  expect(goal.notifications?.map((notification) => notification.kind)).toEqual(['blocked', 'awaiting_merge']);
  const completion = structuredClone(goal.completion);
  const beforeRetry = structuredClone(goal.notifications ?? []);
  await completeGoal('/project', goal.id, sourceSha, 'new evidence', 'approve', undefined, policy, undefined, 'ja');
  expect(goal.pullRequest).toMatchObject({ number: 1950 });
  expect(goal.completion).toEqual({ ...completion, summary: 'new evidence' });
  expect(goal.notifications).toEqual([...beforeRetry,
    expect.objectContaining({ kind: 'awaiting_merge', source: 'goal_pr_published' }),
  ]);
});

it('does not pass saved human checks when resubmitting a different reviewed SHA', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Saved checks', 'ja');
  const previous = structuredClone(goal);
  const nextSha = 'c'.repeat(40);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? nextSha : targetSha);
  const missingChecks = new Error('human checks are required');
  vi.mocked(prepareGoalPullRequest).mockRejectedValueOnce(missingChecks);

  await expect(completeGoal('/project', goal.id, nextSha, 'new evidence', 'approve', undefined, policy, undefined, 'ja'))
    .rejects.toBe(missingChecks);

  expect(prepareGoalPullRequest).toHaveBeenLastCalledWith('/project', previous,
    expect.objectContaining({ goalSha: nextSha }), undefined, 'ja', undefined, expect.any(Function));
});

it('refreshes the completion and notifies the first PR failure on a repeated completion request', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  delete goal.pullRequest;
  const before = structuredClone(goal);
  vi.mocked(prepareGoalPullRequest).mockRejectedValueOnce(new GoalPullRequestUnavailableError('PR unavailable'));
  await completeGoal('/project', goal.id, sourceSha, 'new evidence', 'approve', undefined, policy, undefined, 'ja');
  expect(goal.completion).toEqual({ ...before.completion, summary: 'new evidence' });
  expect(goal.notifications).toEqual([...before.notifications!, expect.objectContaining({ kind: 'blocked', body: expect.stringContaining('PR unavailable') })]);
  expect(goal.pullRequest).toBeUndefined();
  expect(goal.workLog).toEqual([...before.workLog, expect.objectContaining({ summary: 'PR unavailable' })]);
});

it.each([undefined, 'New checks'])('rebuilds current evidence and changes after a body failure with checks %s', async (checks) => {
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? sourceSha : targetSha);
  await completeGoal('/project', goal.id, sourceSha, 'Old evidence', 'approve', undefined, policy, 'Saved checks', 'ja');
  vi.mocked(prepareGoalPullRequest).mockRejectedValueOnce(new GoalPullRequestUnavailableError('body edit unavailable', 'body'));
  const failed = await completeGoal('/project', goal.id, sourceSha, 'Failed evidence', 'approve', undefined, policy, undefined, 'ja');
  expect(failed).toMatchObject({ pullRequestBodyError: 'body edit unavailable' });
  const previous = structuredClone(goal);
  const advancedTarget = 'c'.repeat(40);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? sourceSha : advancedTarget);
  const changes = { filesChanged: 1, additions: 7, deletions: 0,
    files: [{ path: 'current-file.ts', additions: 7, deletions: 0 }], truncated: false, totalsTruncated: false };
  doubles.diff.mockResolvedValueOnce(changes);

  const result = await completeGoal('/project', goal.id, sourceSha, 'Current evidence', 'approve', undefined, policy, checks, 'ja');

  const expected = { ...previous.completion, summary: 'Current evidence', changeSummary: changes,
    humanChecks: checks ?? 'Saved checks' };
  expect(goal.completion).toEqual(expected);
  expect(result).toMatchObject({ completion: expected, goal: { completion: expected, pullRequest: { number: 1950 } } });
  expect(result).not.toHaveProperty('pullRequestBodyError');
  expect(prepareGoalPullRequest).toHaveBeenLastCalledWith('/project', previous, expected, expected.humanChecks,
    'ja', undefined, expect.any(Function));
  expect(doubles.diff).toHaveBeenLastCalledWith('/project', advancedTarget, sourceSha, 50, undefined);
  expect(goal.notifications).toEqual(previous.notifications);
});

it.each(['read', 'update'] as const)('retains the PR and records every body %s failure regardless of blocked notification policy', async (operation) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  const pullRequest = goal.pullRequest;
  const failure = `Goal PR body ${operation} failed`;
  vi.mocked(prepareGoalPullRequest).mockRejectedValue(new GoalPullRequestUnavailableError(failure, 'body'));
  for (const blocked of [true, false]) {
    const previous = structuredClone(goal);
    const result = await completeGoal('/project', goal.id, sourceSha, 'new evidence', 'approve', undefined,
      { ...policy, blocked }, 'New checks', 'ja');
    expect(result).toMatchObject({ pullRequestBodyError: failure, goal: { pullRequest,
      completion: { summary: 'new evidence', humanChecks: 'New checks' } } });
    expect(goal.pullRequest).toEqual(pullRequest);
    expect(goal.workLog).toEqual([...previous.workLog, expect.objectContaining({ summary: failure })]);
    expect(goal.notifications).toEqual(blocked
      ? [...previous.notifications!, expect.objectContaining({ kind: 'blocked', severity: 'error', body: expect.stringContaining(failure) })]
      : previous.notifications);
    expect(saveManagerEvent).toHaveBeenLastCalledWith('/project', { kind: 'pr_failed', goalId: goal.id, expectedSha: sourceSha, reason: failure }, expect.any(Function));
  }
  expect(saveManagerEvent).toHaveBeenCalledTimes(2);
});

it.each([
  'Goal PR push failed: commit_refs',
  'Goal PR creation failed: GitHub unavailable',
])('records each PR publication failure without a retry machine for %s', async (failure) => {
  vi.mocked(prepareGoalPullRequest).mockRejectedValue(new GoalPullRequestUnavailableError(failure));
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  const notification = goal.notifications?.find((saved) => saved.kind === 'blocked');
  expect(notification).toMatchObject({ id: goal.workLog.at(-1)!.id, severity: 'error', body: expect.stringContaining(failure) });
  const events = [...projectManagerDisplayEvents(goal, '/project', 'ja', Date.parse(now), policy)];
  expect(events.filter((event) => event.message.includes(failure))).toEqual([
    expect.objectContaining({
      id: JSON.stringify(['/project', goal.id, 'notification', notification!.id]),
      message: expect.stringContaining(failure),
    }),
  ]);
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  expect(goal.notifications?.filter((saved) => saved.kind === 'blocked')).toHaveLength(2);
  expect(prepareGoalPullRequest).toHaveBeenCalledTimes(2);
  expect(goal.workLog).toHaveLength(2);
  expect(saveManagerEvent).toHaveBeenCalledTimes(2);
  expect(saveManagerEvent).toHaveBeenLastCalledWith('/project', { kind: 'pr_failed', goalId: goal.id, expectedSha: sourceSha, reason: failure }, expect.any(Function));
});

it.each([false, true])('respects disabled blocked notifications while retaining PR failure evidence (saved PR: %s)', async (withPr) => {
  if (withPr) await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  vi.mocked(prepareGoalPullRequest).mockRejectedValue(new GoalPullRequestUnavailableError('Goal PR push failed: commit_refs'));
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, { ...policy, blocked: false }, 'Check', 'ja');
  expect(goal.pullRequest).toBeUndefined();
  expect(goal.notifications?.map((notification) => notification.kind)).toEqual(['awaiting_merge']);
  expect(vi.mocked(saveManagerEvent)).toHaveBeenLastCalledWith('/project', expect.objectContaining({ kind: 'pr_failed', expectedSha: sourceSha, reason: expect.stringContaining('commit_refs') }), expect.any(Function));
  expect(goal.workLog.at(-1)?.summary).toContain('commit_refs');
});


it('does not save completion after cancellation while attempting a PR', async () => {
  const before = structuredClone(goal);
  const controller = new AbortController();
  vi.mocked(prepareGoalPullRequest).mockImplementationOnce(async () => {
    controller.abort();
    throw new GoalPullRequestUnavailableError('push unavailable');
  });
  await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', controller.signal, policy, 'Check', 'ja'))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
});


it.each(['paused', 'aborted'] as const)('does not publish a %s goal on a repeated completion request', async (executionStatus) => {
  vi.mocked(prepareGoalPullRequest).mockRejectedValueOnce(new GoalPullRequestUnavailableError('Goal PR push failed: commit_refs'));
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  vi.mocked(prepareGoalPullRequest).mockClear();
  goal = { ...goal, executionStatus };
  await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja')).rejects.toThrow();
  expect(prepareGoalPullRequest).not.toHaveBeenCalled();
});

it('a repeated completion request reuses completion and saves the PR after a failed push', async () => {
  vi.mocked(prepareGoalPullRequest).mockRejectedValueOnce(new GoalPullRequestUnavailableError('Goal PR push failed: commit_refs'));
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  expect(prepareGoalPullRequest).toHaveBeenCalledTimes(2);
  expect(goal.pullRequest?.number).toBe(1950);
  expect(goal).not.toHaveProperty('pullRequestFailure');
});

it('a repeated completion request does not publish a changed goal tip', async () => {
  vi.mocked(prepareGoalPullRequest).mockRejectedValueOnce(new GoalPullRequestUnavailableError('Goal PR push failed: commit_refs'));
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  vi.mocked(prepareGoalPullRequest).mockClear();
  doubles.sha.mockResolvedValue('b'.repeat(40));
  await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja')).rejects.toThrow();
  expect(prepareGoalPullRequest).not.toHaveBeenCalled();
});


it('keeps an existing PR usable when the manager explicitly submits a newly reviewed SHA', async () => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  const pullRequest = goal.pullRequest!;
  const nextSha = 'c'.repeat(40);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? nextSha : targetSha);
  vi.mocked(prepareGoalPullRequest).mockImplementationOnce(async (_cwd, _goal, _completion, _checks, _language, _signal, assertCurrent) => {
    await assertCurrent();
    return pullRequest;
  });
  await completeGoal('/project', goal.id, nextSha, 'new evidence', 'approve', undefined, policy, 'Check', 'ja');
  expect(goal.pullRequest).toEqual(pullRequest);
  expect(goal.completion?.goalSha).toBe(nextSha);
});

it('records failed pushes of a newly reviewed SHA and restores the existing PR only after a successful retry', async () => {
  const actual = await vi.importActual<typeof import('../infra/goals/pull-request.js')>('../infra/goals/pull-request.js');
  vi.mocked(prepareGoalPullRequest).mockImplementation(actual.prepareGoalPullRequest);
  const pullRequest = { number: 1950, url: 'https://github.com/example/project/pull/1950' };
  publication.git.mockResolvedValue({ output: Buffer.alloc(0), code: 0, truncated: false });
  publication.find.mockReturnValue(pullRequest);
  publication.details.mockResolvedValue({ sameRepository: true, headBranch: goal.branch, baseBranch: goal.integrationBranch });
  goal = { ...goal, completion: { goalBranch: goal.branch, goalSha: sourceSha, targetBranch: goal.integrationBranch,
    summary: 'Previous evidence', humanChecks: 'Check', instructions: [],
    changeSummary: { filesChanged: 1, additions: 2, deletions: 1, files: [], truncated: false, totalsTruncated: false } } };
  let body = ['## 目的', goal.objective, '## 変更', '## 確かめたこと', 'Previous evidence', '## 人が確かめる手順', 'Check'].join('\n\n');
  github.command.mockImplementation(async (args: string[]) => {
    if (args[1] === 'view') return JSON.stringify({ body });
    if (args[1] === 'edit') { body = args[4]!; return ''; }
    throw new Error(`Unexpected PR command: ${args.join(' ')}`);
  });
  await completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  expect(goal.pullRequest).toEqual(pullRequest);
  const nextSha = 'c'.repeat(40);
  doubles.sha.mockImplementation(async (_cwd: string, branch: string) => branch === goal.branch ? nextSha : targetSha);
  publication.git.mockResolvedValueOnce({ output: Buffer.alloc(0), code: 0, truncated: false })
    .mockRejectedValueOnce(new Error('commit_refs'));
  publication.find.mockClear();
  const result = await completeGoal('/project', goal.id, nextSha, 'new evidence', 'approve', undefined, policy, 'Check', 'ja');
  expect(result).toMatchObject({ status: 'awaiting_merge', goal: { pullRequest: undefined, completion: { goalSha: nextSha } } });
  expect(goal.pullRequest).toBeUndefined();
  expect(goal.status).toBe('awaiting_merge');
  expect(vi.mocked(saveManagerEvent)).toHaveBeenLastCalledWith('/project', expect.objectContaining({ kind: 'pr_failed', expectedSha: nextSha, reason: expect.stringContaining('commit_refs') }), expect.any(Function));
  expect(goal.workLog.at(-1)?.summary).toContain('commit_refs');
  expect(goal.notifications?.filter((notice) => notice.kind === 'blocked')).toEqual([
    expect.objectContaining({ id: goal.workLog.at(-1)!.id, severity: 'error' }),
  ]);
  expect(publication.find).not.toHaveBeenCalled();
  const completion = structuredClone(goal.completion);

  publication.git.mockResolvedValueOnce({ output: Buffer.alloc(0), code: 0, truncated: false })
    .mockRejectedValueOnce(new Error('retry push failed'));
  const failedRetry = await completeGoal('/project', goal.id, nextSha, 'new evidence', 'approve', undefined, policy, undefined, 'ja');
  expect(failedRetry).toMatchObject({ goal: { pullRequest: undefined, completion } });
  expect(goal.pullRequest).toBeUndefined();
  expect(goal.workLog.at(-1)?.summary).toContain('retry push failed');
  expect(goal.notifications?.filter((notice) => notice.kind === 'blocked')).toHaveLength(2);
  expect(saveManagerEvent).toHaveBeenCalledTimes(2);
  expect(publication.find).not.toHaveBeenCalled();

  const retried = await completeGoal('/project', goal.id, nextSha, 'new evidence', 'approve', undefined, policy, undefined, 'ja');

  expect(publication.git).toHaveBeenLastCalledWith('/project', ['push', '--', 'origin', `${nextSha}:refs/heads/${goal.branch}`], 4096, undefined);
  expect(publication.find).toHaveBeenCalledExactlyOnceWith(goal.branch, '/project');
  expect(publication.details).toHaveBeenLastCalledWith(pullRequest.number, '/project', undefined);
  expect(publication.create).not.toHaveBeenCalled();
  expect(retried).toMatchObject({ status: 'awaiting_merge', goal: { pullRequest, completion } });
  expect(goal.pullRequest).toEqual(pullRequest);
  expect(goal.completion).toEqual(completion);
  expect(goal).not.toHaveProperty('pullRequestFailure');
});

it.each(['integrate', 'complete'] as const)('stops %s before changing or publishing a divergent goal branch', async (operation) => {
  const error = new Error('Goal branch diverged from origin');
  vi.mocked(synchronizeGoalBranch).mockRejectedValueOnce(error);
  const pending = operation === 'integrate'
    ? integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false)
    : completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check', 'ja');
  await expect(pending).rejects.toBe(error);
  expect(doubles.merge).not.toHaveBeenCalled();
  expect(prepareGoalPullRequest).not.toHaveBeenCalled();
  expect(doubles.update).not.toHaveBeenCalled();
});

describe('goal branch correction', () => {
  const changeSummary = { filesChanged: 1, additions: 2, deletions: 1, files: [], truncated: false, totalsTruncated: false };
  const branchChangedDuringCheck = 'Goal integration branch changed during the completion check';

  it('requires fresh completion evidence after revision and publishes it against the current agreement', async () => {
    const previous = { ...goal, status: 'awaiting_merge' as const, pullRequest: { number: 1950, url: 'https://github.com/example/project/pull/1950' },
      completion: { goalBranch: goal.branch, goalSha: sourceSha, targetBranch: 'main', summary: 'Old evidence', changeSummary, instructions: [] } };
    goal = reviseGoalDefinition(previous, { proposalId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', proposalRevision: 1,
      directorConversationId: conversationId({ kind: 'daemon' }), managerId: conversationId({ kind: 'repository', repositoryDirectory: '/project' }),
      goalRevision: { goalId: goal.id, baseVersion: 1, previous: goalAgreement(goal), reason: 'New criterion agreed' },
      agreement: { ...goalAgreement(goal), acceptanceCriteria: ['Revised criterion'] }, approvedAt: now });
    await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow('not awaiting');
    expect(goal.completion).toBeUndefined();
    const checked = await completeGoal('/project', goal.id, sourceSha, 'Revised criterion verified', 'approve', undefined, policy, 'Check revised criterion', 'en');
    expect(checked).toMatchObject({ goal: { acceptanceCriteriaVersion: 2, acceptanceCriteria: ['Revised criterion'],
      completion: { summary: 'Revised criterion verified', humanChecks: 'Check revised criterion' } } });
    expect(prepareGoalPullRequest).toHaveBeenCalledWith('/project', expect.objectContaining({ acceptanceCriteriaVersion: 2,
      acceptanceCriteria: ['Revised criterion'] }), expect.objectContaining({ summary: 'Revised criterion verified' }),
    'Check revised criterion', 'en', undefined, expect.any(Function));
    expect(goal.definitionHistory![0]!.completion?.summary).toBe('Old evidence');
  });

  it.each([true, false])('rejects completion under an agreement that changes during verification (included: %s)', async (included) => {
    doubles.contentIncluded.mockImplementation(async () => {
      goal = { ...goal, acceptanceCriteriaVersion: 2, acceptanceCriteria: ['New agreed criterion'],
        specifications: { gherkin: 'Feature: New agreed specification' } };
      return included;
    });
    await expect(completeGoal('/project', goal.id, sourceSha, 'Evidence from version one', 'approve', undefined, policy, 'Old checks', 'en'))
      .rejects.toThrow();
    expect(goal).toMatchObject({ status: 'created', acceptanceCriteriaVersion: 2, acceptanceCriteria: ['New agreed criterion'] });
    expect(goal.completion).toBeUndefined();
    expect(saveManagerEvent).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    doubles.tasks.mockReturnValue([]);
  });

  it('corrects the integration branch of a created goal and saves the reason in the work log', async () => {
    const result = await updateGoalBranches('/project', goal.id, 'integration/takt-mcp', 'プルリクエストの宛先が変わったため', undefined);
    expect(goal.integrationBranch).toBe('integration/takt-mcp');
    expect(goal.completion).toBeUndefined();
    expect(goal.workLog).toHaveLength(1);
    expect(goal.workLog.at(-1)?.summary).toBe('プルリクエストの宛先が変わったため');
    expect(result).toMatchObject({ goal: { integrationBranch: 'integration/takt-mcp' }, workLogEntryId: goal.workLog.at(-1)?.id });
  });

  it('corrects the completion target branch of a goal awaiting merge and keeps the other evidence', async () => {
    const completion = { goalBranch: goal.branch, goalSha: sourceSha, targetBranch: 'main', summary: 'evidence', changeSummary, instructions: [] };
    goal = { ...goal, status: 'awaiting_merge', completion };
    await updateGoalBranches('/project', goal.id, 'integration/takt-mcp', '宛先の訂正', undefined);
    expect(goal).toMatchObject({ status: 'awaiting_merge', integrationBranch: 'integration/takt-mcp',
      completion: { ...completion, targetBranch: 'integration/takt-mcp' } });
  });

  it('rejects a completed goal', async () => {
    goal = { ...goal, status: 'completed', completion: {
      goalBranch: goal.branch, goalSha: sourceSha, targetBranch: 'main', targetSha,
      summary: 'evidence', changeSummary, instructions: [],
    } };
    const before = structuredClone(goal);
    await expect(updateGoalBranches('/project', goal.id, 'integration/takt-mcp', '宛先の訂正', undefined))
      .rejects.toThrow('Goal is already completed');
    expect(goal).toEqual(before);
  });

  it.each(['paused', 'aborted'] as const)('rejects a goal that becomes %s after the saved goal is read', async (executionStatus) => {
    doubles.get.mockImplementationOnce(async () => {
      const snapshot = structuredClone(goal);
      goal = { ...goal, executionStatus };
      return snapshot;
    });
    await expect(updateGoalBranches('/project', goal.id, 'integration/takt-mcp', '宛先の訂正', undefined))
      .rejects.toThrow(executionStatus === 'paused'
        ? 'Goal is paused. Resume it before continuing work.'
        : 'Goal is aborted. Work cannot continue for this goal.');
    expect(goal.integrationBranch).toBe('main');
    expect(goal.workLog).toHaveLength(0);
  });

  it('rejects the goal branch itself as the integration branch', async () => {
    const before = structuredClone(goal);
    await expect(updateGoalBranches('/project', goal.id, goal.branch, '宛先の訂正', undefined))
      .rejects.toThrow('The integration branch must differ from the goal branch');
    expect(goal).toEqual(before);
  });

  it('rejects an invalid branch name', async () => {
    const before = structuredClone(goal);
    await expect(updateGoalBranches('/project', goal.id, 'bad branch', '宛先の訂正', undefined)).rejects.toThrow('bad branch');
    expect(goal).toEqual(before);
  });

  it('rejects while a PR merge task for the goal is running', async () => {
    doubles.tasks.mockReturnValue([{ name: 'merge-pr-1950', goalId: goal.id, mergeTask: true, status: 'running' }]);
    const before = structuredClone(goal);
    await expect(updateGoalBranches('/project', goal.id, 'integration/takt-mcp', '宛先の訂正', undefined))
      .rejects.toThrow('A PR merge task is running for this goal');
    expect(goal).toEqual(before);
  });

  it('corrects the branches when no PR merge task for the goal is running', async () => {
    doubles.tasks.mockReturnValue([
      { name: 'merge-pr-1950', goalId: goal.id, mergeTask: true, status: 'completed' },
      { name: 'merge-pr-1951', goalId: 'another-goal', mergeTask: true, status: 'running' },
      { name: 'task', goalId: goal.id, status: 'running' },
    ]);
    await updateGoalBranches('/project', goal.id, 'integration/takt-mcp', '宛先の訂正', undefined);
    expect(goal.integrationBranch).toBe('integration/takt-mcp');
  });

  it('does not complete a goal when the integration branch changes during the completion check', async () => {
    goal = { ...goal, status: 'awaiting_merge', completion: {
      goalBranch: goal.branch, goalSha: sourceSha, targetBranch: 'main',
      summary: 'evidence', changeSummary, instructions: [],
    } };
    doubles.contentIncluded.mockImplementation(async () => {
      goal = { ...goal, integrationBranch: 'release' };
      return true;
    });
    await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow(branchChangedDuringCheck);
    expect(goal.status).toBe('awaiting_merge');
    expect(goal.completion?.targetBranch).toBe('main');
  });

  it('does not return a negative result when the integration branch changes during the completion check', async () => {
    goal = { ...goal, status: 'awaiting_merge', completion: {
      goalBranch: goal.branch, goalSha: sourceSha, targetBranch: 'main',
      summary: 'evidence', changeSummary, instructions: [],
    } };
    doubles.contentIncluded.mockImplementation(async () => {
      goal = { ...goal, integrationBranch: 'release' };
      return false;
    });
    await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow(branchChangedDuringCheck);
    expect(goal.status).toBe('awaiting_merge');
    expect(goal.completion?.targetBranch).toBe('main');
  });

  it.each([true, false])('does not save completion evidence when the integration branch changes during completion (included: %s)', async (included) => {
    doubles.contentIncluded.mockImplementation(async () => {
      goal = { ...goal, integrationBranch: 'release' };
      return included;
    });
    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'approve', undefined, policy, 'Check the result', 'ja'))
      .rejects.toThrow(branchChangedDuringCheck);
    expect(goal).toMatchObject({ status: 'created', integrationBranch: 'release' });
    expect(goal.completion).toBeUndefined();
  });
});

it.each(['approve', 'auto'] as const)('keeps the existing saved PR completion shape for %s', async (mode) => {
  await completeGoal('/project', goal.id, sourceSha, 'evidence', mode, undefined, policy, 'Check', 'ja');

  expect(goal).toMatchObject({ status: 'awaiting_merge', completion: { goalSha: sourceSha, changeSummary: expect.any(Object) } });
  expect(goal.completion).not.toHaveProperty('mode');
});

describe('branch and local completion guards', () => {
  function branchGit(comparisonSha = sourceSha, pushFailure?: Error) {
    publication.git.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'rev-parse') return { output: Buffer.from(`${comparisonSha}\n`), truncated: false, code: 0 };
      if (args[0] === 'push') {
        if (pushFailure !== undefined) throw pushFailure;
        return { output: Buffer.alloc(0), truncated: false, code: 0 };
      }
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
  }

  it('pushes under the same agreement lock if origin appears while waiting', async () => {
    branchGit();
    goalOrigin.has.mockResolvedValue(false);
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, sourceSha, false));
    let lock: true | undefined;
    agreement.lock.mockImplementation(async (_cwd, _id, _signal, action, retry) => {
      goalOrigin.has.mockResolvedValue(true);
      lock = retry;
      try { return await action((write: () => unknown) => write()); }
      finally { lock = undefined; }
    });
    const git = publication.git.getMockImplementation()!;
    publication.git.mockImplementation(async (...args) => {
      if (args[1][0] === 'push') {
        expect(lock).toBe(true);
        expect(agreement.lock).toHaveBeenCalledOnce();
      }
      return git(...args);
    });
    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'branch', undefined, policy, undefined, 'en'))
      .resolves.toMatchObject({ status: 'completed' });
    expect(agreement.lock.mock.calls.map((args) => args[4])).toEqual([true]);
    expect(publication.git.mock.calls.filter(([, args]) => args[0] === 'push')).toHaveLength(1);
  });

  it('completes in branch mode if the active PR merge task finishes before the agreement lock is acquired', async () => {
    branchGit();
    goalOrigin.has.mockResolvedValue(false);
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, sourceSha, false));
    const task = { name: 'merge-pr-1950', goalId: goal.id, mergeTask: true, status: 'running' };
    doubles.tasks.mockReturnValue([task]);
    agreement.lock.mockImplementationOnce(async (_cwd, _id, _signal, action) => {
      doubles.tasks.mockReturnValue([{ ...task, status: 'completed' }]);
      return action((write: () => unknown) => write());
    });

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'branch', undefined, policy, undefined, 'en'))
      .resolves.toMatchObject({ status: 'completed', goal: { status: 'completed' } });
    expect(publication.git.mock.calls.some(([, args]) => args[0] === 'push')).toBe(false);
  });

  it.each([true, false])('returns the sanitized push failure reason in blocked responses when blocked notifications are %s', async (blocked) => {
    branchGit(sourceSha, new Error('remote push rejected'));
    goalOrigin.has.mockResolvedValue(true);

    const result = await completeGoal('/project', goal.id, sourceSha, 'evidence', 'branch', undefined,
      { ...policy, blocked }, 'Check', 'ja');

    expect(result).toMatchObject({ status: 'blocked', reason: expect.stringContaining('remote push rejected') });
    const reason = result.reason as string;
    expect(goal.workLog.at(-1)?.summary).toBe(reason);
    if (blocked) expect(goal.notifications?.at(-1)).toMatchObject({ kind: 'blocked', severity: 'error', body: reason });
    else expect(goal.notifications?.some((notification) => notification.kind === 'blocked')).toBeFalsy();
    expect(goal.status).toBe('created');
    expect(goal.completion).toBeUndefined();
  });

  it('retains the paused state and records a failed push that was already in progress', async () => {
    branchGit(sourceSha, new Error('remote push rejected'));
    goalOrigin.has.mockResolvedValue(true);
    const run = publication.git.getMockImplementation()!;
    publication.git.mockImplementation(async (cwd: string, args: string[]) => {
      if (args[0] === 'push') goal = { ...goal, executionStatus: 'paused' };
      return run(cwd, args);
    });

    const result = await completeGoal('/project', goal.id, sourceSha, 'evidence', 'branch', undefined, policy, 'Check', 'ja');

    expect(result).toMatchObject({ status: 'blocked', reason: expect.stringContaining('remote push rejected') });
    expect(goal).toMatchObject({ status: 'created', executionStatus: 'paused' });
    expect(goal.completion).toBeUndefined();
    expect(goal.workLog.at(-1)?.summary).toBe(result.reason);
    expect(goal.notifications?.at(-1)).toMatchObject({ kind: 'blocked', body: result.reason });
  });

  it.each(['pending', 'running'] as const)('rejects branch completion if a PR merge task becomes %s during preparation', async (status) => {
    branchGit();
    doubles.tasks.mockReturnValueOnce([]).mockReturnValue([{ name: 'old-pr-task', goalId: goal.id, mergeTask: true, status }]);
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, sourceSha, false));

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'branch', undefined, policy, 'Check', 'ja'))
      .rejects.toThrow(/old-pr-task/u);

    expect(goal.status).toBe('created');
    expect(goal.completion).toBeUndefined();
  });

  it('does not save a branch completion when the goal branch tip changes before the save', async () => {
    branchGit();
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, 'd'.repeat(40), false));

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'branch', undefined, policy, 'Check', 'ja'))
      .rejects.toThrow();

    expect(goal).toMatchObject({ status: 'created' });
    expect(goal.completion).toBeUndefined();
    expect(goal.notifications?.some((notification) => notification.kind === 'completed')).toBeFalsy();
  });

  it('saves a branch completion when the goal branch tip still matches the reviewed SHA', async () => {
    branchGit();
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, sourceSha, false));

    const result = await completeGoal('/project', goal.id, sourceSha, 'evidence', 'branch', undefined, policy, 'Check', 'ja');

    expect(result).toMatchObject({ status: 'completed', sha: sourceSha, goal: { status: 'completed', completion: {
      mode: 'branch', goalSha: sourceSha, targetSha: sourceSha, changeSummary: expect.any(Object),
    } } });
  });

  it('does not save a local completion when the goal branch tip changes before the save', async () => {
    doubles.localMerge.mockImplementation(async (_cwd, _sha, _branch, _targetSha, _signal, saveCompletion) => {
      const saved = await saveCompletion(targetSha, vi.fn(), vi.fn());
      return { status: 'merged', sha: targetSha, saved };
    });
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, 'd'.repeat(40), false));

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'local', undefined, policy, 'Check', 'ja'))
      .rejects.toThrow();

    expect(goal).toMatchObject({ status: 'created' });
    expect(goal.completion).toBeUndefined();
    expect(goal.notifications?.some((notification) => notification.kind === 'completed')).toBeFalsy();
  });

  it('rejects a local completion before updating the target if the goal is paused during preparation', async () => {
    const updateTarget = vi.fn();
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, sourceSha, false));
    doubles.localMerge.mockImplementation(async (_cwd, _sha, _branch, _targetSha, _signal, saveCompletion) => {
      goal = { ...goal, executionStatus: 'paused' };
      await saveCompletion(targetSha, updateTarget, vi.fn());
    });

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'local', undefined, policy, 'Check', 'ja'))
      .rejects.toThrow();

    expect(goal).toMatchObject({ status: 'created', executionStatus: 'paused' });
    expect(goal.completion).toBeUndefined();
    expect(updateTarget).not.toHaveBeenCalled();
  });

  it('rechecks the approved local destination before updating the target ref', async () => {
    const updateTarget = vi.fn();
    doubles.registeredTarget.mockReturnValueOnce(goal.integrationBranch).mockReturnValue('release');
    doubles.gitSync.mockImplementation((_command: string, args: string[]) => syncGitResult(args, sourceSha, false));
    doubles.localMerge.mockImplementation(async (_cwd, _sha, _branch, _targetSha, _signal, saveCompletion) => {
      await saveCompletion(targetSha, updateTarget, vi.fn());
    });

    await expect(completeGoal('/project', goal.id, sourceSha, 'evidence', 'local', undefined, policy, 'Check', 'ja'))
      .rejects.toThrow(/registered integration branch release/u);

    expect(goal.status).toBe('created');
    expect(goal.completion).toBeUndefined();
    expect(updateTarget).not.toHaveBeenCalled();
  });

  it('holds the goal agreement lock while integrating a task', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    agreement.lock.mockImplementation(async (_cwd: string, _id: string, _signal: AbortSignal | undefined,
      action: (measureWrite: import('../infra/daemon/lock.js').MeasureSaveWrite) => Promise<unknown>) => {
      await gate;
      return action((write) => write());
    });

    const pending = integrateGoalTask('/project', goal.id, 'task', sourceSha, undefined, policy, 'ja', false);
    await vi.waitFor(() => expect(agreement.lock).toHaveBeenCalled());
    expect(agreement.lock).toHaveBeenCalledWith('/project', goal.id, undefined, expect.any(Function), true);
    expect(doubles.merge).not.toHaveBeenCalled();
    expect(doubles.update).not.toHaveBeenCalled();
    release();

    expect(await pending).toMatchObject({ status: 'merged', sha: targetSha });
    expect(agreement.lock).toHaveBeenCalledTimes(1);
    expect(doubles.merge).toHaveBeenCalledOnce();
  });
});
