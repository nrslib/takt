import { dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
const doubles = vi.hoisted(() => ({ text: vi.fn(), updateRef: vi.fn(), readRef: vi.fn(), writeRef: vi.fn(), removeRef: vi.fn(), run: vi.fn(), sha: vi.fn(), shaSync: vi.fn(), worktreesSync: vi.fn(), included: vi.fn(), create: vi.fn(), remove: vi.fn(), rmdir: vi.fn(), warn: vi.fn(), environment: vi.fn(), suppress: vi.fn() }));
vi.mock('../infra/goals/git-command.js', () => ({
  buildGoalGitEnvironment: doubles.environment, compareAndUpdateGoalBranch: doubles.updateRef, goalGitText: doubles.text, runGoalGit: doubles.run,
  resolveGoalBranchSha: doubles.sha, isGoalCommitIncluded: doubles.included,
  readGoalWorktreePorcelainSync: doubles.worktreesSync, resolveGoalBranchShaSync: doubles.shaSync,
  readGoalIntegrationRef: doubles.readRef, compareAndWriteGoalIntegrationRef: doubles.writeRef, removeGoalIntegrationRef: doubles.removeRef,
}));
vi.mock('../infra/task/git-merge-environment.js', () => ({ suppressMergeDrivers: doubles.suppress }));
vi.mock('node:fs/promises', () => ({ mkdtemp: doubles.create, rm: doubles.remove, rmdir: doubles.rmdir }));
vi.mock('../shared/utils/debug.js', () => ({ createLogger: () => ({ warn: doubles.warn }) }));
import { checkedOutGoalWorktrees, mergeGoalBranch, mergeGoalShaIntoLocalTarget, resumeGoalBranchMerge } from '../infra/goals/merge-git.js';
import { GoalPublicationUnknownError } from '../infra/goals/store.js';
const oldSha = 'a'.repeat(40);
const source = 'b'.repeat(40);
const merged = 'c'.repeat(40);
const tree = 'd'.repeat(40);
beforeEach(() => {
  vi.resetAllMocks();
  doubles.create.mockResolvedValue('/temporary');
  doubles.sha.mockResolvedValue(oldSha);
  doubles.shaSync.mockReturnValue(oldSha);
  doubles.worktreesSync.mockReturnValue('');
  doubles.included.mockResolvedValue(false);
  doubles.text.mockImplementation(async (_cwd: string, args: string[]) => args[0] === 'rev-parse' ? merged : '');
  doubles.run.mockImplementation(async (_cwd: string, args: string[]) => ({
    output: Buffer.from(args[0] === 'worktree' ? 'worktree /human\0HEAD aaaa\0branch refs/heads/feature\0\0' : ''),
    truncated: false, code: args[0] === 'config' ? 1 : 0,
  }));
  doubles.environment.mockResolvedValue({ GIT_LITERAL_PATHSPECS: '1' });
  doubles.suppress.mockImplementation((_cwd: string, environment: NodeJS.ProcessEnv) => environment);
});
describe('isolated goal Git merge', () => {
  const integrationRef = 'refs/takt/goal-integration/fixture';
  const merge = () => mergeGoalBranch('/project', source, 'main', undefined, async (sha, updateTarget, onSaved) => {
    updateTarget();
    onSaved();
    return sha;
  }, integrationRef);

  it('matches only the full branch field and preserves NUL-delimited worktree paths', () => {
    const records = 'worktree /repo/branch refs/heads/takt/goal\nlocked\0HEAD aaaa\0detached\0\0'
      + 'worktree /copy\0HEAD aaaa\0branch refs/heads/takt/goal-copy\0locked takt/goal\0\0'
      + 'worktree /bare\0bare\0\0worktree /gone\0HEAD aaaa\0detached\0prunable takt/goal\0\0'
      + 'worktree /real\npath\0HEAD aaaa\0branch refs/heads/takt/goal\0\0';
    expect(checkedOutGoalWorktrees(records, 'takt/goal')).toEqual(['/real\npath']);
  });
  it('rejects an initially checked-out target without creating a clone', async () => {
    doubles.run.mockResolvedValue({ output: Buffer.from('worktree /human\0branch refs/heads/main\0\0'), truncated: false, code: 0 });
    expect(await merge()).toEqual({ status: 'checked_out', worktrees: ['/human'] });
    expect(doubles.create).not.toHaveBeenCalled();
    expect(doubles.text).not.toHaveBeenCalled();
  });
  it('skips an already included commit so retry does not create another merge', async () => {
    doubles.included.mockResolvedValue(true);
    expect(await merge()).toEqual({ status: 'included', sha: oldSha });
    expect(doubles.create).not.toHaveBeenCalled();
  });
  it('keeps the integration ref if saving an included merge fails again', async () => {
    const failure = new Error('save still unavailable');
    doubles.readRef.mockResolvedValue(merged);
    doubles.included.mockResolvedValue(true);
    const resume = (save: (verifyTarget: () => void) => Promise<string>) =>
      resumeGoalBranchMerge('/project', 'main', oldSha, integrationRef, undefined, save);

    await expect(resume(async (verifyTarget) => { verifyTarget(); throw failure; })).rejects.toBe(failure);
    expect(doubles.removeRef).not.toHaveBeenCalled();

    expect(await resume(async (verifyTarget) => { verifyTarget(); return 'saved'; })).toBe('saved');
    expect(doubles.removeRef).toHaveBeenCalledExactlyOnceWith('/project', integrationRef, merged, expect.anything());
    expect(doubles.updateRef).not.toHaveBeenCalled();
  });
  it('publishes objects, rechecks worktrees and conditionally updates the original reference', async () => {
    expect(await merge()).toEqual({ status: 'merged', sha: merged, saved: merged });
    expect(doubles.text).toHaveBeenCalledWith('/project', ['clone', '--shared', '--no-checkout', '--', '/project', '/temporary/repository'], undefined);
    expect(doubles.run).toHaveBeenCalledWith('/temporary/repository', ['merge', '--no-ff', '--no-edit', source], 4096, undefined, [0, 1]);
    expect(doubles.writeRef).toHaveBeenCalledExactlyOnceWith('/project', integrationRef, merged, undefined, expect.anything());
    expect(doubles.updateRef).toHaveBeenCalledExactlyOnceWith('/project', 'main', merged, oldSha,
      { GIT_LITERAL_PATHSPECS: '1' }, { name: integrationRef, sha: merged });
    expect(doubles.writeRef.mock.invocationCallOrder[0]).toBeLessThan(doubles.updateRef.mock.invocationCallOrder[0]!);
    expect(doubles.removeRef).toHaveBeenCalledExactlyOnceWith('/project', integrationRef, merged, expect.anything());
    expect(doubles.worktreesSync).toHaveBeenCalledOnce();
    expect(doubles.remove).toHaveBeenCalledOnce();
  });
  it('does not publish if a target becomes checked out after the isolated merge', async () => {
    doubles.worktreesSync.mockReturnValue('worktree /later\0branch refs/heads/main\0\0');
    expect(await merge()).toEqual({ status: 'checked_out', worktrees: ['/later'] });
    expect(doubles.updateRef).not.toHaveBeenCalled();
    expect(doubles.remove).toHaveBeenCalledWith('/temporary', { recursive: true, force: true });
  });
  it('retains the integration ref when a checkout prevents rolling back a failed save', async () => {
    const failure = new Error('Saving the completed goal failed');
    const saving = mergeGoalBranch('/project', source, 'main', undefined, async (_sha, updateTarget) => {
      updateTarget();
      doubles.worktreesSync.mockReturnValue('worktree /later\0branch refs/heads/main\0\0');
      throw failure;
    }, integrationRef);

    await expect(saving).rejects.toBe(failure);
    expect(doubles.updateRef).toHaveBeenCalledOnce();
    expect(doubles.writeRef).toHaveBeenCalledExactlyOnceWith('/project', integrationRef, merged, undefined, expect.anything());
    expect(doubles.removeRef).not.toHaveBeenCalled();
  });

  it('aborts conflicts, returns literal file names and removes the clone', async () => {
    doubles.run.mockImplementation(async (_cwd: string, args: string[]) => ({
      output: Buffer.from(args[0] === 'diff' ? 'file\tname\n.txt\0' : ''),
      truncated: false, code: args[0] === 'merge' || args[0] === 'config' ? 1 : 0,
    }));
    expect(await merge()).toEqual({ status: 'conflict', conflicts: ['file\tname\n.txt'] });
    expect(doubles.text).toHaveBeenCalledWith('/temporary/repository', ['merge', '--abort'], undefined);
    expect(doubles.updateRef).not.toHaveBeenCalled();
    expect(doubles.remove).toHaveBeenCalledOnce();
  });
  it('propagates conditional update failure and removes the clone', async () => {
    doubles.updateRef.mockImplementation(() => { throw new Error('target changed'); });
    await expect(merge()).rejects.toThrow();
    expect(doubles.updateRef).toHaveBeenCalledExactlyOnceWith('/project', 'main', merged, oldSha,
      { GIT_LITERAL_PATHSPECS: '1' }, { name: integrationRef, sha: merged });
    expect(doubles.removeRef).not.toHaveBeenCalled();
    expect(doubles.remove).toHaveBeenCalledOnce();
  });
  it('compares the retained integration ref when preparing a new merge candidate', async () => {
    const retained = 'e'.repeat(40);
    const changed = new Error('operation ref changed after reading it');
    doubles.readRef.mockResolvedValue(retained);
    doubles.writeRef.mockImplementation(() => { throw changed; });

    await expect(merge()).rejects.toBe(changed);
    expect(doubles.writeRef).toHaveBeenCalledExactlyOnceWith('/project', integrationRef, merged, retained, expect.anything());
    expect(doubles.updateRef).not.toHaveBeenCalled();
    expect(doubles.removeRef).not.toHaveBeenCalled();
  });
  it('removes a partial clone after clone creation fails', async () => {
    doubles.text.mockRejectedValue(new Error('clone failure'));
    await expect(merge()).rejects.toThrow();
    expect(doubles.remove).toHaveBeenCalledOnce();
  });
  it('preserves the merge result when cleanup fails', async () => {
    const cleanupError = new Error('cleanup failed');
    doubles.remove.mockRejectedValue(cleanupError);

    expect(await merge()).toEqual({ status: 'merged', sha: merged, saved: merged });
    expect(doubles.warn).toHaveBeenCalledWith(expect.any(String), { path: '/temporary', error: String(cleanupError) });
    expect(doubles.remove).toHaveBeenCalledOnce();
  });
  it('preserves the original Git error when cleanup fails', async () => {
    const gitError = new Error('target changed');
    const cleanupError = new Error('cleanup failed');
    doubles.updateRef.mockImplementation(() => { throw gitError; });
    doubles.remove.mockRejectedValue(cleanupError);

    await expect(merge()).rejects.toBe(gitError);
    expect(doubles.warn).toHaveBeenCalledWith(expect.any(String), { path: '/temporary', error: String(cleanupError) });
    expect(doubles.remove).toHaveBeenCalledOnce();
  });
  it('preserves conflict files and aborts the merge when cleanup fails', async () => {
    const cleanupError = new Error('cleanup failed');
    doubles.remove.mockRejectedValue(cleanupError);
    doubles.run.mockImplementation(async (_cwd: string, args: string[]) => ({
      output: Buffer.from(args[0] === 'diff' ? 'conflict.txt\0' : ''),
      truncated: false, code: args[0] === 'merge' || args[0] === 'config' ? 1 : 0,
    }));

    expect(await merge())
      .toEqual({ status: 'conflict', conflicts: ['conflict.txt'] });
    expect(doubles.text).toHaveBeenCalledWith('/temporary/repository', ['merge', '--abort'], undefined);
    expect(doubles.updateRef).not.toHaveBeenCalled();
    expect(doubles.warn).toHaveBeenCalledWith(expect.any(String), { path: '/temporary', error: String(cleanupError) });
  });
  it('preserves checked-out worktree paths without updating the reference when cleanup fails', async () => {
    const cleanupError = new Error('cleanup failed');
    doubles.remove.mockRejectedValue(cleanupError);
    doubles.worktreesSync.mockReturnValue('worktree /later\0branch refs/heads/main\0\0');

    expect(await merge())
      .toEqual({ status: 'checked_out', worktrees: ['/later'] });
    expect(doubles.updateRef).not.toHaveBeenCalled();
    expect(doubles.warn).toHaveBeenCalledWith(expect.any(String), { path: '/temporary', error: String(cleanupError) });
  });
  it('refuses to publish when the complete worktree list cannot be captured', async () => {
    doubles.run.mockResolvedValue({ output: Buffer.alloc(0), truncated: true, code: 0 });
    await expect(merge()).rejects.toThrow();
    expect(doubles.create).not.toHaveBeenCalled();
  });
});

describe('local target merge', () => {
  function mergeTreeGit(order: string[]) {
    let checks = 0;
    doubles.run.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'worktree') {
        order.push(`worktree-list-${++checks}`);
        return { output: Buffer.from(''), truncated: false, code: 0 };
      }
      if (args[0] === 'merge-tree') {
        order.push('merge-tree');
        return { output: Buffer.from(`${tree}\n`), truncated: false, code: 0 };
      }
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
    doubles.text.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'worktree' && args[1] === 'add') { order.push('worktree-add'); return ''; }
      if (args[0] === 'worktree' && args[1] === 'remove') { order.push('worktree-remove'); return ''; }
      order.push(args[0]!);
      if (args[0] === 'commit-tree') return merged;
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
    doubles.updateRef.mockImplementation(() => { order.push('update-ref'); });
    doubles.rmdir.mockImplementation(async () => { order.push('rmdir'); });
  }

  async function save(sha: string, updateTarget: () => void, onSaved: () => void) {
    updateTarget();
    onSaved();
    return { targetSha: sha };
  }

  it('holds the target in a temporary worktree under the OS temp directory for the pre-update guard and conditional update', async () => {
    const order: string[] = [];
    mergeTreeGit(order);

    expect(await mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, async (sha, updateTarget, onSaved) => {
      order.push('verify-completion');
      const saved = await save(sha, updateTarget, onSaved);
      order.push('saved-completion');
      return saved;
    })).toEqual({ status: 'merged', sha: merged, saved: { targetSha: merged } });

    expect(order.indexOf('worktree-list-1')).toBeLessThan(order.indexOf('merge-tree'));
    expect(order.indexOf('merge-tree')).toBeLessThan(order.indexOf('commit-tree'));
    expect(order.indexOf('commit-tree')).toBeLessThan(order.indexOf('worktree-add'));
    expect(order.indexOf('worktree-add')).toBeLessThan(order.indexOf('verify-completion'));
    expect(order.indexOf('verify-completion')).toBeLessThan(order.indexOf('update-ref'));
    expect(order.indexOf('update-ref')).toBeLessThan(order.indexOf('saved-completion'));
    expect(order.indexOf('saved-completion')).toBeLessThan(order.indexOf('worktree-remove'));
    expect(order.indexOf('update-ref')).toBeLessThan(order.indexOf('rmdir'));
    expect(doubles.create).toHaveBeenCalledOnce();
    const template = doubles.create.mock.calls[0]![0] as string;
    expect(dirname(template)).toBe(tmpdir());
    const addCall = doubles.text.mock.calls.find(([, args]) => args[0] === 'worktree' && args[1] === 'add');
    expect(addCall).toBeDefined();
    expect(addCall?.[0]).toBe('/project');
    const addArgs = addCall?.[1] as string[];
    expect(addArgs.slice(0, 3)).toEqual(['worktree', 'add', '--no-checkout']);
    expect(addArgs[4]).toBe('main');
    const worktreePath = addArgs[3]!;
    expect(dirname(worktreePath)).toBe('/temporary');
    expect(doubles.updateRef).toHaveBeenCalledWith('/project', 'main', merged, oldSha, expect.anything());
    expect(doubles.text).toHaveBeenCalledWith('/project', ['worktree', 'remove', '--force', '--force', worktreePath], undefined, expect.anything());
    expect(doubles.rmdir).toHaveBeenCalledWith('/temporary');
    expect(doubles.remove).not.toHaveBeenCalled();
  });

  it('keeps the local target unchanged when the pre-update guard fails', async () => {
    mergeTreeGit([]);
    const failure = new Error('Reviewed SHA changed');

    await expect(mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, async () => {
      throw failure;
    })).rejects.toBe(failure);

    expect(doubles.text).toHaveBeenCalledWith('/project', ['worktree', 'remove', '--force', '--force', '/temporary/worktree'], undefined, expect.anything());
    expect(doubles.updateRef).not.toHaveBeenCalled();
  });

  it('stops as checked out without updating when the target is checked out before the temporary worktree is added', async () => {
    const order: string[] = [];
    let checks = 0;
    doubles.run.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'worktree') {
        checks += 1;
        return { output: Buffer.from(checks === 1 ? '' : 'worktree /later\0HEAD aaaa\0branch refs/heads/main\0\0'), truncated: false, code: 0 };
      }
      if (args[0] === 'merge-tree') return { output: Buffer.from(`${tree}\n`), truncated: false, code: 0 };
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
    const addFailure = new Error("fatal: 'main' is already used by worktree at /later");
    doubles.text.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'commit-tree') return merged;
      if (args[0] === 'worktree' && args[1] === 'add') throw addFailure;
      if (args[0] === 'worktree' && args[1] === 'remove') return '';
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
    doubles.rmdir.mockImplementation(async () => { order.push('rmdir'); });
    const saveCompletion = vi.fn(save);

    expect(await mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, saveCompletion))
      .toEqual({ status: 'checked_out', worktrees: ['/later'] });

    expect(saveCompletion).not.toHaveBeenCalled();
    expect(checks).toBe(2);
    expect(doubles.updateRef).not.toHaveBeenCalled();
    expect(doubles.text.mock.calls.filter(([, args]) => args[0] === 'worktree').map(([, args]) => args)).toEqual([
      ['worktree', 'add', '--no-checkout', '/temporary/worktree', 'main'],
      ['worktree', 'remove', '--force', '--force', '/temporary/worktree'],
    ]);
    expect(doubles.rmdir).toHaveBeenCalledWith('/temporary');
    expect(doubles.remove).not.toHaveBeenCalled();
    expect(order).toContain('rmdir');
  });

  it('propagates a temporary worktree add failure when the target is not checked out', async () => {
    const order: string[] = [];
    doubles.run.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'worktree') return { output: Buffer.from(''), truncated: false, code: 0 };
      if (args[0] === 'merge-tree') return { output: Buffer.from(`${tree}\n`), truncated: false, code: 0 };
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
    const addFailure = new Error('Git worktree add failed (128): unable to create temporary worktree');
    doubles.text.mockImplementation(async (_cwd: string, args: string[]) => {
      if (args[0] === 'commit-tree') return merged;
      if (args[0] === 'worktree' && args[1] === 'add') throw addFailure;
      if (args[0] === 'worktree' && args[1] === 'remove') return '';
      throw new Error(`Unexpected Git command: ${args.join(' ')}`);
    });
    doubles.rmdir.mockImplementation(async () => { order.push('rmdir'); });

    await expect(mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, save)).rejects.toBe(addFailure);

    expect(doubles.updateRef).not.toHaveBeenCalled();
    expect(doubles.rmdir).toHaveBeenCalledWith('/temporary');
    expect(doubles.remove).not.toHaveBeenCalled();
    expect(order).toContain('rmdir');
  });

  it('cleans up the temporary worktree when completion is cancelled before updating the ref', async () => {
    const controller = new AbortController();
    const abortError = new Error('aborted');
    mergeTreeGit([]);

    await expect(mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, controller.signal, (sha, updateTarget, onSaved) => {
      controller.abort(abortError);
      return save(sha, updateTarget, onSaved);
    })).rejects.toBe(abortError);

    expect(doubles.updateRef).not.toHaveBeenCalled();
    const removeCall = doubles.text.mock.calls.find(([, args]) => args[0] === 'worktree' && args[1] === 'remove');
    expect(removeCall).toBeDefined();
    expect(removeCall?.[2]).toBeUndefined();
    expect((removeCall?.[1] as string[]).slice(0, 4)).toEqual(['worktree', 'remove', '--force', '--force']);
    expect(doubles.rmdir).toHaveBeenCalledWith('/temporary');
    expect(doubles.remove).not.toHaveBeenCalled();
  });

  it('preserves the merge result and leaves the worktree for recovery when Git removal fails', async () => {
    mergeTreeGit([]);
    const cleanupError = new Error('worktree remove failed');
    doubles.rmdir.mockRejectedValue(Object.assign(new Error('directory still contains the worktree'), { code: 'ENOTEMPTY' }));
    const baseText = doubles.text.getMockImplementation()!;
    doubles.text.mockImplementation(async (_cwd: string, args: string[], signal: AbortSignal | undefined, env: NodeJS.ProcessEnv | undefined) => {
      if (args[0] === 'worktree' && args[1] === 'remove') throw cleanupError;
      return baseText(_cwd, args, signal, env);
    });

    expect(await mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, save)).toEqual({ status: 'merged', sha: merged, saved: { targetSha: merged } });
    expect(doubles.warn.mock.calls.map(([, details]) => details.path)).toEqual(['/temporary/worktree', '/temporary']);
    expect(doubles.rmdir).toHaveBeenCalledWith('/temporary');
    expect(doubles.remove).not.toHaveBeenCalled();
    expect(doubles.text.mock.calls.filter(([, args]) => args[0] === 'worktree').map(([, args]) => args)).toEqual([
      ['worktree', 'add', '--no-checkout', '/temporary/worktree', 'main'],
      ['worktree', 'remove', '--force', '--force', '/temporary/worktree'],
    ]);
  });

  it('preserves the merge result and warns when removing the temporary folder fails', async () => {
    mergeTreeGit([]);
    const cleanupError = new Error('cleanup failed');
    doubles.rmdir.mockRejectedValue(cleanupError);

    expect(await mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, save)).toEqual({ status: 'merged', sha: merged, saved: { targetSha: merged } });
    expect(doubles.warn).toHaveBeenCalled();
    expect(doubles.rmdir).toHaveBeenCalledWith('/temporary');
    expect(doubles.remove).not.toHaveBeenCalled();
  });

  it('preserves the save error and reports a failed rollback when the target changes again', async () => {
    mergeTreeGit([]);
    const error = new Error('saved record write failed');
    const rollbackError = new Error('target now points to another commit');
    doubles.updateRef.mockImplementationOnce(() => undefined).mockImplementationOnce(() => { throw rollbackError; });

    const completion = mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, async (_sha, updateTarget) => {
      updateTarget();
      throw error;
    });

    await expect(completion).rejects.toMatchObject({ errors: [error, rollbackError], message: expect.stringContaining(error.message) });
    expect(doubles.updateRef).toHaveBeenNthCalledWith(2, '/project', 'main', oldSha, merged, expect.anything());
  });

  it('does not roll back a recorded completion if releasing the goal file lock fails', async () => {
    mergeTreeGit([]);
    const error = new Error('lock release failed');

    const completion = mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, async (sha, updateTarget, onSaved) => {
      await save(sha, updateTarget, onSaved);
      throw error;
    });

    await expect(completion).rejects.toBe(error);
    expect(doubles.updateRef).toHaveBeenCalledExactlyOnceWith('/project', 'main', merged, oldSha, expect.anything());
  });

  it('preserves the ref if the publication result is unknown and releasing the lock also fails', async () => {
    mergeTreeGit([]);
    const publication = new GoalPublicationUnknownError(new Error('rename result lost'));
    const error = new AggregateError([publication, new Error('lock release failed')], 'Save and lock release failed');
    const completion = mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, async (_sha, updateTarget) => {
      updateTarget();
      throw error;
    });

    await expect(completion).rejects.toBe(error);
    expect(doubles.updateRef).toHaveBeenCalledExactlyOnceWith('/project', 'main', merged, oldSha, expect.anything());
  });

  it('preserves the original Git error when temporary worktree cleanup fails', async () => {
    const order: string[] = [];
    mergeTreeGit(order);
    const gitError = new Error('target changed');
    const cleanupError = new Error('worktree remove failed');
    const baseText = doubles.text.getMockImplementation()!;
    doubles.text.mockImplementation(async (_cwd: string, args: string[], signal: AbortSignal | undefined, env: NodeJS.ProcessEnv | undefined) => {
      if (args[0] === 'worktree' && args[1] === 'remove') throw cleanupError;
      return baseText(_cwd, args, signal, env);
    });

    doubles.updateRef.mockImplementation(() => { throw gitError; });
    await expect(mergeGoalShaIntoLocalTarget('/project', source, 'main', oldSha, undefined, save)).rejects.toBe(gitError);
    expect(doubles.warn).toHaveBeenCalled();
    expect(doubles.rmdir).toHaveBeenCalledWith('/temporary');
    expect(doubles.remove).not.toHaveBeenCalled();
    expect(doubles.text.mock.calls.filter(([, args]) => args[0] === 'worktree').map(([, args]) => args)).toEqual([
      ['worktree', 'add', '--no-checkout', '/temporary/worktree', 'main'],
      ['worktree', 'remove', '--force', '--force', '/temporary/worktree'],
    ]);
    expect(order).toContain('rmdir');
  });
});
