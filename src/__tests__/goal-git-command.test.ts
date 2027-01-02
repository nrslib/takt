import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Goal } from '../infra/goals/schema.js';
import { goalRecord } from './helpers/goal-fixtures.js';
const doubles = vi.hoisted(() => ({ spawn: vi.fn(), spawnSync: vi.fn(), execFile: vi.fn(), environment: vi.fn(), get: vi.fn(), update: vi.fn() }));
vi.mock('node:child_process', async (original) => ({ ...await original<typeof import('node:child_process')>(), spawnSync: doubles.spawnSync, execFile: doubles.execFile }));
vi.mock('../shared/utils/spawn.js', () => ({ spawnManagedProcess: doubles.spawn }));
vi.mock('../infra/task/git-environment.js', () => ({ buildSafeGitEnvironment: doubles.environment }));
vi.mock('../infra/goals/store.js', () => ({ GoalStore: class { get = doubles.get; getSync() { return structuredClone(goal); } update = doubles.update; } }));
import { fetchGoalIntegrationBranchSha, goalGitText, hasGoalMergeBase, hasGoalRemoteBranch, hasUnpublishedPrWork, isGoalCommitIncluded, isGoalContentIncluded, isGoalContentIncludedSync, observeRemoteHeadBeforePush, resolveGoalBranchSha, runGoalGit } from '../infra/goals/git-command.js';
import { checkGoalCompletion } from '../infra/goals/integration.js';
const sourceSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);
const policy = { question: true, awaiting_merge: true, completed: true, progress: true, blocked: true, custom: true };
let goal: Goal;
beforeEach(() => {
  vi.resetAllMocks(); doubles.environment.mockResolvedValue({ GIT_LITERAL_PATHSPECS: '1' });
  const initial = goalRecord();
  goal = { ...initial, status: 'awaiting_merge', completion: {
    goalBranch: initial.branch, goalSha: sourceSha, targetBranch: initial.integrationBranch,
    summary: 'evidence', instructions: [],
    changeSummary: { filesChanged: 2, additions: 2, deletions: 0, files: [], truncated: false, totalsTruncated: false },
  } };
  doubles.get.mockImplementation(async () => structuredClone(goal));
  doubles.update.mockImplementation(async (_id: string, transform: (current: Goal) => Goal) => {
    goal = transform(goal); return structuredClone(goal);
  });
});
function processOutput(chunks: Buffer[], code = 0, error = '') {
  const result = managedOutput(chunks, code, error);
  doubles.spawn.mockReturnValueOnce(result);
  return result.terminate;
}
function managedOutput(chunks: Buffer[], code: number, error: string) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const terminate = vi.fn();
  return {
    child: { stdout, stderr },
    wait: async () => {
      for (const chunk of chunks) stdout.emit('data', chunk);
      stderr.emit('data', Buffer.from(error));
      return { code, signal: null };
    }, terminate,
  };
}

it('fetches only the saved target into its remote tracking ref and resolves that commit', async () => {
  processOutput([]);
  processOutput([Buffer.from(`${targetSha}\n`)]);
  expect(await fetchGoalIntegrationBranchSha('/project', 'release', undefined)).toBe(targetSha);
  expect(doubles.spawn.mock.calls[0]![1]).toEqual(expect.arrayContaining([
    'fetch', '--no-tags', '--no-write-fetch-head', 'origin', '+refs/heads/release:refs/remotes/origin/release',
  ]));
  expect(doubles.spawn.mock.calls[1]![1]).toContain('refs/remotes/origin/release^{commit}');
});

it.each(['fetch', 'resolve'] as const)('propagates a remote target %s failure without a local fallback', async (stage) => {
  if (stage === 'resolve') processOutput([]);
  processOutput([], 1, 'target unavailable');
  await expect(fetchGoalIntegrationBranchSha('/project', 'main', undefined)).rejects.toThrow();
  expect(doubles.spawn).toHaveBeenCalledTimes(stage === 'fetch' ? 1 : 2);
  expect(doubles.spawn.mock.calls.every(([, args]) => !args.includes('refs/heads/main^{commit}'))).toBe(true);
});
it.each([0, 2])('propagates cancellation when remote branch inspection finishes with exit code %s', async (code) => {
  const controller = new AbortController();
  const error = new Error('inspection cancelled');
  const process = managedOutput(code === 0 ? [Buffer.from(`${targetSha}\trefs/heads/main\n`)] : [], code, '');
  doubles.spawn.mockReturnValueOnce({ ...process, wait: async () => {
    const result = await process.wait();
    controller.abort(error);
    return result;
  } });

  await expect(hasGoalRemoteBranch('/project', 'main', controller.signal)).rejects.toBe(error);
});

it.each(['caller', 'deadline'] as const)('discards an HTTPS ref returned at the %s abort', async (source) => {
  const controller = new AbortController();
  const reason = new Error('HTTPS observation stopped');
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  if (source === 'deadline') timeout.mockReturnValueOnce(controller.signal);
  const ref = 'refs/heads/main';
  const process = managedOutput([Buffer.from(`${targetSha}\t${ref}\n`)], 0, '');
  doubles.spawn.mockReturnValueOnce({ ...process, wait: async () => {
    const result = await process.wait();
    controller.abort(reason);
    return result;
  } });
  try {
    const observed = observeRemoteHeadBeforePush('/project', ['https://git.example/project.git'], ref, {
      env: {}, signal: source === 'caller' ? controller.signal : undefined,
    });
    if (source === 'caller') await expect(observed).rejects.toBe(reason);
    else await expect(observed).resolves.toBeUndefined();
  } finally {
    timeout.mockRestore();
  }
});
it.each([
  ['refs/heads/main', true],
  ['refs/heads/refs/heads/main', false],
] as const)('checks the exact remote branch ref %s', async (advertisedRef, expected) => {
  processOutput([Buffer.from(`${targetSha}\t${advertisedRef}\n`)]);
  expect(await hasGoalRemoteBranch('/project', 'main', undefined)).toBe(expected);
});

it('retains only bounded bytes while draining arbitrary stdout chunks', async () => {
  processOutput([Buffer.from('abc'), Buffer.alloc(100000, 'd'), Buffer.alloc(100000, 'e')]);
  expect(await runGoalGit('/project', ['diff'], 5, undefined)).toEqual({ output: Buffer.from('abcdd'), truncated: true, code: 0 });
  expect(doubles.spawn.mock.calls[0]![2]).toMatchObject({ env: { GIT_LITERAL_PATHSPECS: '1' } });
});
it('distinguishes a non-ancestor from a Git failure', async () => {
  processOutput([], 1);
  expect(await isGoalCommitIncluded('/project', 'a', 'b', undefined)).toBe(false);
  processOutput([], 128, 'missing object');
  await expect(isGoalCommitIncluded('/project', 'a', 'b', undefined)).rejects.toThrow();
});
it('resolves a common ancestor with merge-base for two commits', async () => {
  processOutput([]);
  expect(await hasGoalMergeBase('/project', sourceSha, targetSha, undefined)).toBe(true);
  const args = doubles.spawn.mock.calls[0]![1] as string[];
  expect(args.slice(args.indexOf('merge-base'))).toEqual(['merge-base', sourceSha, targetSha]);
});
it('reports only merge-base exit code 1 as an absent common ancestor', async () => {
  processOutput([], 1);
  expect(await hasGoalMergeBase('/project', sourceSha, targetSha, undefined)).toBe(false);
});
it('propagates a merge-base failure instead of reporting an absent ancestor', async () => {
  processOutput([], 128, 'missing object');
  await expect(hasGoalMergeBase('/project', sourceSha, targetSha, undefined)).rejects.toThrow();
});
function prStatus(head: string, changes = ''): Buffer {
  return Buffer.from(`# branch.oid ${head}\0# branch.head feature/pr\0${changes}`);
}
it('detects uncommitted PR work without querying the remote', async () => {
  processOutput([Buffer.from(' M code.txt\n')]);
  expect(await hasUnpublishedPrWork('/clone', 'feature/pr', undefined, undefined, 'removal')).toBe(true);
  expect(doubles.spawn).toHaveBeenCalledOnce();
  expect(doubles.spawn.mock.calls[0]![1]).toEqual(expect.arrayContaining(['status', '--porcelain', '--untracked-files=all']));
});
it.each([0, 1])('checks PR HEAD against the current remote tip (containment: %s)', async (code) => {
  processOutput([]);
  const tip = Buffer.from(`${targetSha}\trefs/heads/feature/pr\n`);
  processOutput([tip]);
  processOutput([]);
  processOutput([Buffer.from(sourceSha)]);
  processOutput([], code);
  if (code === 0) {
    processOutput([tip]);
    processOutput([prStatus(sourceSha)]);
  }
  expect(await hasUnpublishedPrWork('/clone', 'feature/pr', undefined, undefined, 'removal')).toBe(code === 1);
  expect(doubles.spawn.mock.calls[1]![1]).toEqual(expect.arrayContaining([
    'ls-remote', '--exit-code', '--heads', 'origin', 'refs/heads/feature/pr',
  ]));
  expect(doubles.spawn.mock.calls[4]![1]).toEqual(expect.arrayContaining(['merge-base', '--is-ancestor', sourceSha, targetSha]));
});
it.each(['matching', 'moved', 'deleted'])('revalidates an observed PR tip during automatic cleanup (%s)', async (change) => {
  processOutput([]);
  processOutput([]);
  processOutput([Buffer.from(sourceSha)]);
  processOutput([], 0);
  if (change === 'deleted') processOutput([], 2);
  else processOutput([Buffer.from(`${change === 'matching' ? targetSha : sourceSha}\trefs/heads/feature/pr\n`)]);
  if (change === 'matching') processOutput([prStatus(sourceSha)]);
  expect(await hasUnpublishedPrWork('/clone', 'feature/pr', targetSha, undefined)).toBe(change !== 'matching');
  expect(doubles.spawn.mock.calls[4]![1]).toContain('ls-remote');
});
it.each(['clean', 'dirty', 'moved', 'no provider tip'])(
  'only allows cleanup after branch deletion with a confirmed merged tip and a clean clone (%s)', async (condition) => {
    processOutput([]);
    const sha = condition === 'no provider tip' ? undefined : targetSha;
    if (sha === undefined) processOutput([Buffer.from(`${targetSha}\trefs/heads/feature/pr\n`)]);
    processOutput([]);
    processOutput([Buffer.from(sourceSha)]);
    processOutput([], 0);
    if (condition === 'moved') processOutput([Buffer.from(`${sourceSha}\trefs/heads/feature/pr\n`)]);
    else processOutput([], 2);
    if (condition === 'clean' || condition === 'dirty') {
      processOutput([prStatus(sourceSha, condition === 'dirty' ? '? local.txt\0' : '')]);
    }
    expect(await hasUnpublishedPrWork('/clone', 'feature/pr', sha, undefined, 'merged')).toBe(condition !== 'clean');
  },
);
it('does not authorize removal when fetching a missing PR commit fails', async () => {
  processOutput([]);
  processOutput([], 1);
  processOutput([], 128, 'remote unavailable');
  await expect(hasUnpublishedPrWork('/clone', 'feature/pr', targetSha, undefined, 'removal')).rejects.toThrow('fetch failed');
});
it.each([undefined, targetSha])('retains a clone missing the published commit during automatic cleanup (%s)', async (sha) => {
  processOutput([]);
  if (sha === undefined) processOutput([Buffer.from(`${targetSha}\trefs/heads/feature/pr\n`)]);
  processOutput([], 1);
  expect(await hasUnpublishedPrWork('/clone', 'feature/pr', sha, undefined)).toBe(true);
  expect(doubles.spawn.mock.calls.at(-1)![1]).toContain('rev-parse');
});
it('uses only the exact PR branch when ls-remote returns multiple suffix matches', async () => {
  const refs = Buffer.from(`${sourceSha}\trefs/heads/refs/heads/feature/pr\n${targetSha}\trefs/heads/feature/pr\n`);
  processOutput([]);
  processOutput([refs]);
  processOutput([]);
  processOutput([Buffer.from(sourceSha)]);
  processOutput([]);
  processOutput([refs]);
  processOutput([prStatus(sourceSha)]);
  expect(await hasUnpublishedPrWork('/clone', 'feature/pr', undefined, undefined, 'removal')).toBe(false);
  expect(doubles.spawn.mock.calls[4]![1]).toContain(targetSha);
});
it.each([['moved', 1], ['deleted', 1], ['moved', 0], ['deleted', 0]] as const)(
  'keeps the clone if the branch was %s before the final check (rev-parse %s)', async (change, code) => {
    processOutput([]);
    processOutput([Buffer.from(`${targetSha}\trefs/heads/feature/pr\n`)]);
    processOutput([], code);
    if (code === 1) processOutput([]);
    processOutput([Buffer.from(sourceSha)]);
    processOutput([]);
    if (change === 'deleted') processOutput([], 2);
    else processOutput([Buffer.from(`${sourceSha}\trefs/heads/feature/pr\n`)]);
    expect(await hasUnpublishedPrWork('/clone', 'feature/pr', undefined, undefined, 'removal')).toBe(true);
    expect(doubles.spawn.mock.calls.at(-1)![1]).toContain('ls-remote');
  },
);
it.each([['edit', 0], ['edit', 1], ['commit', 0], ['commit', 1]] as const)(
  'keeps a local %s during removal (rev-parse %s)', async (change, code) => {
    const tip = Buffer.from(`${targetSha}\trefs/heads/feature/pr\n`);
    processOutput([]);
    processOutput([tip]);
    processOutput([], code);
    if (code === 1) processOutput([]);
    processOutput([Buffer.from(sourceSha)]);
    processOutput([]);
    processOutput([tip]);
    processOutput([change === 'edit' ? prStatus(sourceSha, '? local.txt\0') : prStatus('c'.repeat(40))]);
    expect(await hasUnpublishedPrWork('/clone', 'feature/pr', undefined, undefined, 'removal')).toBe(true);
    const checks = doubles.spawn.mock.calls.slice(3 + code).map((call) => call[1].slice(4));
    expect(checks[1]).toEqual(['merge-base', '--is-ancestor', sourceSha, targetSha]);
    expect(checks[2][0]).toBe('ls-remote');
    expect(checks.at(-1)).toEqual(['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=all', '-z']);
  },
);
it('keeps PR work if the remote branch is missing', async () => {
  processOutput([]);
  processOutput([], 2);
  expect(await hasUnpublishedPrWork('/clone', 'feature/pr', undefined, undefined, 'removal')).toBe(true);
});
it.each(['status', 'remote', 'containment', 'overflow'] as const)('propagates PR work inspection failure at %s', async (stage) => {
  if (stage !== 'status') processOutput([]);
  if (stage === 'containment') processOutput([Buffer.from(`${targetSha}\trefs/heads/feature/pr\n`)]);
  if (stage === 'containment') {
    processOutput([]);
    processOutput([Buffer.from(sourceSha)]);
  }
  if (stage === 'overflow') processOutput([Buffer.alloc(4097)]);
  else processOutput([], 128, 'Git unavailable');
  await expect(hasUnpublishedPrWork('/clone', 'feature/pr', undefined, undefined, 'removal')).rejects.toThrow();
});
it('rejects incomplete output when a complete Git result is required', async () => {
  processOutput([Buffer.alloc(8 * 1024 * 1024 + 1)]);
  await expect(goalGitText('/project', ['worktree', 'list'], undefined)).rejects.toThrow();
});
it('resolves a fully qualified local branch commit and rejects invalid branch input', async () => {
  processOutput([Buffer.from('a'.repeat(40) + '\n')]);
  expect(await resolveGoalBranchSha('/project', 'main', undefined)).toBe('a'.repeat(40));
  expect(doubles.spawn.mock.calls[0]![1]).toContain('refs/heads/main^{commit}');
  await expect(resolveGoalBranchSha('/project', '-option', undefined)).rejects.toThrow();
});
it('does not start a child for an already cancelled operation', async () => {
  const controller = new AbortController(); controller.abort();
  await expect(runGoalGit('/project', ['diff'], 100, controller.signal)).rejects.toThrow();
  expect(doubles.spawn).not.toHaveBeenCalled();
});
it('cancels Git config reads during environment preparation without starting the goal command', async () => {
  const { buildSafeGitEnvironment } = await vi.importActual<typeof import('../infra/task/git-environment.js')>('../infra/task/git-environment.js');
  doubles.environment.mockImplementation(buildSafeGitEnvironment);
  const controller = new AbortController();
  const error = Object.assign(new Error('cancelled'), { name: 'AbortError', code: 'ABORT_ERR' });
  doubles.execFile.mockImplementation((
    _command: string, _args: string[], options: { signal?: AbortSignal }, callback: (error: Error, stdout: string) => void,
  ) => {
    options.signal?.addEventListener('abort', () => callback(error, ''), { once: true });
  });

  const result = runGoalGit('/project', ['diff'], 100, controller.signal);
  expect(doubles.execFile.mock.calls[0]?.[2]?.signal).toBe(controller.signal);
  controller.abort();
  await expect(result).rejects.toBe(error);
  expect(doubles.spawn).not.toHaveBeenCalled();
});
it('terminates a process when capture streams are unavailable', async () => {
  const terminate = vi.fn();
  doubles.spawn.mockReturnValue({ child: { stdout: null, stderr: null }, terminate });
  await expect(runGoalGit('/project', ['diff'], 100, undefined)).rejects.toThrow();
  expect(terminate).toHaveBeenCalledOnce();
});

it('uses a supplied environment without rebuilding it', async () => {
  processOutput([Buffer.from('ok')]);
  const environment = { CUSTOM_ENVIRONMENT: '1' };
  expect(await runGoalGit('/project', ['diff'], 100, undefined, [0], environment)).toMatchObject({ code: 0 });
  expect(doubles.environment).not.toHaveBeenCalled();
  expect(doubles.spawn.mock.calls[0]![2]).toMatchObject({ env: environment });
});

it('forwards a supplied environment through the ancestry check', async () => {
  processOutput([], 0);
  const environment = { CUSTOM_ENVIRONMENT: '1' };
  expect(await isGoalCommitIncluded('/project', sourceSha, targetSha, undefined, environment)).toBe(true);
  expect(doubles.environment).not.toHaveBeenCalled();
  expect(doubles.spawn.mock.calls[0]![2]).toMatchObject({ env: environment });
});

it('forwards a supplied environment through branch resolution', async () => {
  processOutput([Buffer.from(`${targetSha}\n`)]);
  const environment = { CUSTOM_ENVIRONMENT: '1' };
  expect(await resolveGoalBranchSha('/project', 'main', undefined, environment)).toBe(targetSha);
  expect(doubles.environment).not.toHaveBeenCalled();
  expect(doubles.spawn.mock.calls[0]![2]).toMatchObject({ env: environment });
});

function ancestryInspection(code: number) {
  doubles.spawn.mockImplementation((_command: string, args: string[]) => {
    if (args.includes('remote')) return managedOutput([], 0, '');
    if (args.includes('rev-parse')) return managedOutput([Buffer.from(`${targetSha}\n`)], 0, '');
    if (args.includes('--is-ancestor')) return managedOutput([], code, code === 0 ? '' : 'missing object');
    throw new Error(`Unexpected Git command: ${args.join(' ')}`);
  });
}

it('completes an ancestor without requesting content comparison', async () => {
  ancestryInspection(0);

  expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toMatchObject({ included: true, targetSha });
});

it('does not save completion after an ancestry check fails', async () => {
  ancestryInspection(128);
  const before = structuredClone(goal);

  await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow();
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
});

interface GitResponse { output: string; code: number }
function contentGit(
  merge: GitResponse, targetTree: string,
  version: GitResponse | Error = { output: 'git version 2.37.3\n', code: 0 },
): void {
  const respond = (args: string[]): GitResponse => {
    if (args.includes('remote')) return { output: '', code: 0 };
    if (args.includes('--version')) {
      if (version instanceof Error) throw version;
      return version;
    }
    if (args.includes('--is-ancestor')) return { output: '', code: 1 };
    if (args.includes('merge-tree')) return merge;
    if (args.includes('rev-parse')) return { output: `${args.includes(`${targetSha}^{tree}`) ? targetTree : targetSha}\n`, code: 0 };
    throw new Error(`Unexpected Git command: ${args.join(' ')}`);
  };
  doubles.spawn.mockImplementation((_command: string, args: string[]) => {
    const result = respond(args);
    return managedOutput([Buffer.from(result.output)], result.code, 'fixture Git failure');
  });
  doubles.spawnSync.mockImplementation((_command: string, args: string[]) => {
    const result = respond(args);
    const stdout = Buffer.from(result.output);
    const stderr = Buffer.from('fixture Git failure');
    return { pid: 1, output: [null, stdout, stderr], stdout, stderr, status: result.code, signal: null };
  });
}

describe.each(['async', 'sync'] as const)('%s content inclusion', (mode) => {
  const include = async () => mode === 'async'
    ? isGoalContentIncluded('/project', sourceSha, targetSha, undefined)
    : isGoalContentIncludedSync('/project', sourceSha, targetSha, { GIT_LITERAL_PATHSPECS: '1' });
  const commands = () => (mode === 'async' ? doubles.spawn : doubles.spawnSync).mock.calls.map(([, args]) => args as string[]);
  const expectMergeAttempt = () => expect(commands()).toContainEqual(expect.arrayContaining([
    'merge-tree', '--write-tree', targetSha, sourceSha,
  ]));

  it.each([40, 64])('compares the first merge output line with the target tree for a %i-digit OID', async (length) => {
    const tree = 'd'.repeat(length);
    contentGit({ output: `${tree}\ninformation\n`, code: 0 }, tree);

    expect(await include()).toBe(true);
    const mergeArgs = commands().find((args) => args.includes('merge-tree'))!;
    expect(mergeArgs.slice(mergeArgs.indexOf('merge-tree'))).toEqual(['merge-tree', '--write-tree', targetSha, sourceSha]);
    expect(commands().some((args) => args.includes('rev-parse') && args.includes(`${targetSha}^{tree}`))).toBe(true);
    expect(commands().some((args) => args.includes('--version'))).toBe(false);
  });

  it('returns false when the clean merge produces a different tree', async () => {
    contentGit({ output: `${'d'.repeat(40)}\n`, code: 0 }, 'e'.repeat(40));
    expect(await include()).toBe(false);
    expectMergeAttempt();
    expect(commands().some((args) => args.includes('--version'))).toBe(false);
  });

  it('returns false without throwing when the three-way merge conflicts', async () => {
    contentGit({ output: `${'d'.repeat(40)}\nCONFLICT (content): src/a.ts\n`, code: 1 }, 'd'.repeat(40));
    expect(await include()).toBe(false);
    expectMergeAttempt();
    expect(commands().some((args) => args.includes('--version'))).toBe(false);
  });

  it.each([2, 128])('propagates merge exit code %i instead of reporting non-inclusion', async (code) => {
    contentGit({ output: `${'d'.repeat(40)}\n`, code }, 'd'.repeat(40));
    await expect(include()).rejects.toThrow(
      `Git >= 2.38 is required for git merge-tree --write-tree. Detected Git: git version 2.37.3. Goal Git merge-tree failed (${code}): fixture Git failure`,
    );
    expectMergeAttempt();
    expect(commands().map((args) => args.slice(4))).toEqual([
      ['merge-base', '--is-ancestor', sourceSha, targetSha],
      ['merge-tree', '--write-tree', targetSha, sourceSha],
      ['--version'],
    ]);
    const calls = (mode === 'async' ? doubles.spawn : doubles.spawnSync).mock.calls;
    expect(calls.at(-1)![2]).toMatchObject({ cwd: '/project', env: { GIT_LITERAL_PATHSPECS: '1' } });
  });

  it.each([
    { name: 'a failed command', version: { output: 'git version 2.37.3\n', code: 128 } },
    { name: 'a process error', version: new Error('version unavailable') },
    { name: 'empty output', version: { output: '', code: 0 } },
    { name: 'whitespace output', version: { output: ' \n', code: 0 } },
  ])('preserves the merge failure without a version after $name', async ({ version }) => {
    contentGit({ output: '', code: 128 }, 'd'.repeat(40), version);

    await expect(include()).rejects.toThrow(
      'Git >= 2.38 is required for git merge-tree --write-tree. Goal Git merge-tree failed (128): fixture Git failure',
    );
    expect(commands().map((args) => args.slice(4))).toEqual([
      ['merge-base', '--is-ancestor', sourceSha, targetSha],
      ['merge-tree', '--write-tree', targetSha, sourceSha],
      ['--version'],
    ]);
  });

  it.each([
    { name: 'empty output', output: '' },
    { name: 'empty first line', output: `\n${'d'.repeat(40)}\n` },
    { name: 'diagnostic before a valid OID', output: `information\n${'d'.repeat(40)}\n` },
    { name: 'non-hexadecimal characters', output: `${'g'.repeat(40)}\n` },
    ...[39, 41, 63, 65].map((length) => ({ name: `${length}-digit OID`, output: `${'d'.repeat(length)}\n` })),
  ])('rejects $name instead of searching later lines', async ({ output }) => {
    contentGit({ output, code: 0 }, 'd'.repeat(40));
    await expect(include()).rejects.toThrow();
    expectMergeAttempt();
  });

  it('rejects an invalid target tree OID', async () => {
    contentGit({ output: `${'d'.repeat(40)}\n`, code: 0 }, 'invalid-tree');
    await expect(include()).rejects.toThrow();
    expectMergeAttempt();
  });

  it('rejects conflict output without a valid tree OID', async () => {
    contentGit({ output: 'CONFLICT (content): src/a.ts\n', code: 1 }, 'd'.repeat(40));
    await expect(include()).rejects.toThrow();
    expectMergeAttempt();
  });
});

it.each([
  { name: 'a matching tree', output: `${'d'.repeat(40)}\n`, code: 0, included: true },
  { name: 'a different tree', output: `${'e'.repeat(40)}\n`, code: 0, included: false },
  { name: 'a conflict', output: `${'d'.repeat(40)}\nCONFLICT\n`, code: 1, included: false },
])('saves completion only for included content with $name', async ({ output, code, included }) => {
  contentGit({ output, code }, 'd'.repeat(40));
  const before = structuredClone(goal);

  expect(await checkGoalCompletion('/project', goal.id, undefined, policy)).toMatchObject({ included });
  if (included) {
    expect(goal).toMatchObject({ status: 'completed', completion: { goalSha: sourceSha, targetSha } });
  } else {
    expect(goal).toEqual(before);
    expect(doubles.update).not.toHaveBeenCalled();
  }
});

it.each([
  { name: 'a merge failure', output: '', code: 128 },
  { name: 'a diagnostic before the OID', output: `information\n${'d'.repeat(40)}\n`, code: 0 },
  { name: 'truncated merge output', output: `${'d'.repeat(40)}\n${'x'.repeat(8 * 1024 * 1024)}`, code: 0 },
])('does not save completion after $name', async ({ output, code }) => {
  contentGit({ output, code }, 'd'.repeat(40));
  const before = structuredClone(goal);

  await expect(checkGoalCompletion('/project', goal.id, undefined, policy)).rejects.toThrow();
  expect(goal).toEqual(before);
  expect(doubles.update).not.toHaveBeenCalled();
  expect(doubles.spawn.mock.calls.some(([, args]) => args.includes('merge-tree'))).toBe(true);
});
