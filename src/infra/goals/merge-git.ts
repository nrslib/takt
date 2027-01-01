import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { toLocalBranchRef } from '../../shared/utils/gitBranchValidation.js';
import { createLogger } from '../../shared/utils/debug.js';
import { safeExternalErrorMessage } from '../../shared/utils/safeExternalErrorMessage.js';
import {
  buildGoalGitEnvironment, compareAndUpdateGoalBranch, compareAndWriteGoalIntegrationRef, goalGitText, isGoalCommitIncluded, readGoalIntegrationRef,
  readGoalWorktreePorcelainSync, removeGoalIntegrationRef, resolveGoalBranchSha, resolveGoalBranchShaSync, runGoalGit,
} from './git-command.js';
import { suppressMergeDrivers } from '../task/git-merge-environment.js';
import { GoalPublicationUnknownError } from './store.js';

const log = createLogger('goal-merge');

export type GoalMergeResult =
  | { status: 'merged'; sha: string }
  | { status: 'checked_out'; worktrees: string[] }
  | { status: 'conflict'; conflicts: string[] };

type SaveMerge<T> = (sha: string, updateTarget: () => void, onSaved: () => void) => Promise<T>;
type SavedMerge<T> = Exclude<GoalMergeResult, { status: 'merged' }> | { status: 'merged'; sha: string; saved: T };

class GoalMergeTargetCheckedOut extends Error {
  constructor(readonly worktrees: string[]) { super('Goal merge target is checked out'); }
}

function isPublicationUnknown(error: unknown): boolean {
  return error instanceof GoalPublicationUnknownError
    || (error instanceof AggregateError && error.errors.some(isPublicationUnknown));
}

export function checkedOutGoalWorktrees(porcelain: string, branch: string): string[] {
  const ref = toLocalBranchRef(branch);
  return porcelain.split('\0\0').flatMap((record) => {
    const fields = record.split('\0');
    const path = fields.find((field) => field.startsWith('worktree '));
    return path !== undefined && fields.includes(`branch ${ref}`) ? [path.slice('worktree '.length)] : [];
  });
}

export async function targetWorktrees(cwd: string, branch: string, signal: AbortSignal | undefined): Promise<string[]> {
  const result = await runGoalGit(cwd, ['worktree', 'list', '--porcelain', '-z'], 8 * 1024 * 1024, signal);
  if (result.truncated) throw new Error('Cannot verify every worktree: Git output exceeds the limit');
  return checkedOutGoalWorktrees(result.output.toString('utf8'), branch);
}

const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function cleanupLocalWorktree(
  cwd: string, temporary: string, worktreePath: string, env: NodeJS.ProcessEnv,
): Promise<void> {
  try {
    // A failed add may have registered this worktree, and Git requires two force flags if it is locked.
    await goalGitText(cwd, ['worktree', 'remove', '--force', '--force', worktreePath], undefined, env);
  } catch (error) {
    log.warn('Failed to remove temporary goal worktree', { path: worktreePath, error: String(error) });
  }
  try {
    // Keep the worktree and its Git metadata together if Git could not remove it.
    await rmdir(temporary);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      log.warn('Could not remove temporary goal worktree directory', { path: temporary, error: String(error) });
    }
  }
}

function verifyGoalMergeTarget(cwd: string, branch: string, sha: string, env: NodeJS.ProcessEnv): void {
  if (resolveGoalBranchShaSync(cwd, branch, env) !== sha) throw new Error('Goal merge target changed before saving');
}

async function saveMerge<T>(cwd: string, targetBranch: string, targetSha: string, resultSha: string,
  env: NodeJS.ProcessEnv, signal: AbortSignal | undefined, save: SaveMerge<T>,
  integration?: { ref: string; previousSha: string | undefined; verifyCheckout: () => void },
): Promise<SavedMerge<T>> {
  const integrationGuard = integration === undefined ? [] as const : [{ name: integration.ref, sha: resultSha }] as const;
  let integrationRefWritten = false;
  let updated = false;
  let recorded = false;
  try {
    const saved = await save(resultSha, () => {
      signal?.throwIfAborted();
      if (updated || resultSha === targetSha) {
        verifyGoalMergeTarget(cwd, targetBranch, resultSha, env);
        return;
      }
      if (integration !== undefined) {
        // Git can leave earlier ref updates in place when a later write fails.
        if (!integrationRefWritten) {
          compareAndWriteGoalIntegrationRef(cwd, integration.ref, resultSha, integration.previousSha, env);
          integrationRefWritten = true;
        }
        integration.verifyCheckout();
      }
      compareAndUpdateGoalBranch(cwd, targetBranch, resultSha, targetSha, env, ...integrationGuard);
      updated = true;
    }, () => { recorded = true; });
    if (updated && recorded && integration !== undefined) clearIntegrationRef(cwd, integration.ref, resultSha, env);
    return { status: 'merged', sha: resultSha, saved };
  } catch (error) {
    if (updated && !recorded && !isPublicationUnknown(error)) {
      try {
        integration?.verifyCheckout();
        compareAndUpdateGoalBranch(cwd, targetBranch, targetSha, resultSha, env, ...integrationGuard);
      }
      catch (rollbackError) {
        if (rollbackError instanceof GoalMergeTargetCheckedOut) throw error;
        const failure = safeExternalErrorMessage(error);
        const detail = failure === 'permission denied' ? 'insufficient permissions to write the completion record' : failure;
        throw new AggregateError([error, rollbackError], `Could not roll back ${targetBranch} from ${resultSha} to ${targetSha} after saving failed: ${detail}`);
      }
      if (integration !== undefined) clearIntegrationRef(cwd, integration.ref, resultSha, env);
    }
    if (error instanceof GoalMergeTargetCheckedOut) return { status: 'checked_out', worktrees: error.worktrees };
    throw error;
  }
}

function clearIntegrationRef(cwd: string, ref: string, sha: string, env: NodeJS.ProcessEnv): void {
  try {
    removeGoalIntegrationRef(cwd, ref, sha, env);
  } catch (error) {
    log.warn('Failed to remove goal integration ref', { ref, sha, error: String(error) });
  }
}

export async function resumeGoalBranchMerge<T>(
  cwd: string, targetBranch: string, targetSha: string, integrationRef: string, signal: AbortSignal | undefined,
  save: (verifyTarget: () => void) => Promise<T>,
): Promise<T | undefined> {
  const env = await buildGoalGitEnvironment(cwd, signal);
  const mergedSha = await readGoalIntegrationRef(cwd, integrationRef, signal, env);
  if (mergedSha === undefined || !await isGoalCommitIncluded(cwd, mergedSha, targetSha, signal, env)) return undefined;
  const saved = await save(() => {
    signal?.throwIfAborted();
    verifyGoalMergeTarget(cwd, targetBranch, targetSha, env);
  });
  clearIntegrationRef(cwd, integrationRef, mergedSha, env);
  return saved;
}

export async function mergeGoalShaIntoLocalTarget<T>(
  cwd: string, sourceSha: string, targetBranch: string, targetSha: string, signal: AbortSignal | undefined,
  saveCompletion: SaveMerge<T>,
): Promise<SavedMerge<T>> {
  const env = suppressMergeDrivers(cwd, await buildGoalGitEnvironment(cwd, signal));
  const worktrees = await targetWorktrees(cwd, targetBranch, signal);
  if (worktrees.length > 0) return { status: 'checked_out', worktrees };
  let resultSha: string;
  if (await isGoalCommitIncluded(cwd, sourceSha, targetSha, signal, env)) {
    resultSha = targetSha;
  } else if (await isGoalCommitIncluded(cwd, targetSha, sourceSha, signal, env)) {
    resultSha = sourceSha;
  } else {
    const merged = await runGoalGit(cwd, ['merge-tree', '--write-tree', targetSha, sourceSha], 8 * 1024 * 1024, signal, [0, 1], env);
    if (merged.truncated) throw new Error('Local merge tree output exceeds the limit');
    const lines = merged.output.toString('utf8').split('\n');
    const tree = lines[0]!.trim();
    if (!OBJECT_ID.test(tree)) throw new Error('Git merge-tree returned an incomplete tree ID');
    if (merged.code === 1) return { status: 'conflict', conflicts: lines.slice(1).filter((line) => line.trim() !== '') };
    resultSha = (await goalGitText(cwd, ['commit-tree', tree, '-p', targetSha, '-p', sourceSha, '-m', `Merge commit '${sourceSha}' into ${targetBranch}`], signal, env)).trim();
    if (!OBJECT_ID.test(resultSha)) throw new Error('Git commit-tree returned an incomplete object ID');
  }
  signal?.throwIfAborted();
  const temporary = await mkdtemp(join(tmpdir(), 'takt-goal-local-'));
  const worktreePath = join(temporary, 'worktree');
  try {
    try {
      // update-ref の間、一時作業コピーで取り込み先を保持し、別の作業コピーからの checkout を防ぐ。
      await goalGitText(cwd, ['worktree', 'add', '--no-checkout', worktreePath, targetBranch], signal, env);
    } catch (error) {
      if (signal?.aborted) throw error;
      const currentWorktrees = await targetWorktrees(cwd, targetBranch, signal);
      if (currentWorktrees.length > 0) return { status: 'checked_out', worktrees: currentWorktrees };
      throw error;
    }
    return await saveMerge(cwd, targetBranch, targetSha, resultSha, env, signal, saveCompletion);
  } finally {
    await cleanupLocalWorktree(cwd, temporary, worktreePath, env);
  }
}

export async function mergeGoalBranch<T>(
  cwd: string, sourceSha: string, targetBranch: string, signal: AbortSignal | undefined,
  save: SaveMerge<T>, integrationRef: string,
): Promise<SavedMerge<T> | { status: 'included'; sha: string }> {
  const targetSha = await resolveGoalBranchSha(cwd, targetBranch, signal);
  if (await isGoalCommitIncluded(cwd, sourceSha, targetSha, signal)) {
    return { status: 'included', sha: targetSha };
  }
  const env = await buildGoalGitEnvironment(cwd, signal);
  const worktrees = await targetWorktrees(cwd, targetBranch, signal);
  if (worktrees.length > 0) return { status: 'checked_out', worktrees };
  const previousIntegrationSha = await readGoalIntegrationRef(cwd, integrationRef, signal, env);
  const temporary = await mkdtemp(join(tmpdir(), 'takt-goal-merge-'));
  const clone = join(temporary, 'repository');
  try {
    await goalGitText(cwd, ['clone', '--shared', '--no-checkout', '--', cwd, clone], signal);
    for (const key of ['user.name', 'user.email']) {
      const value = await runGoalGit(cwd, ['config', '--get', key], 4096, signal, [0, 1]);
      if (value.truncated) throw new Error(`Git ${key} exceeds the limit`);
      if (value.code === 0) await goalGitText(clone, ['config', '--local', key, value.output.toString('utf8').trim()], signal);
    }
    await goalGitText(clone, ['fetch', '--no-tags', '--no-write-fetch-head', '--', cwd, targetSha, sourceSha], signal);
    await goalGitText(clone, ['checkout', '--detach', targetSha], signal);
    const merge = await runGoalGit(clone, ['merge', '--no-ff', '--no-edit', sourceSha], 4096, signal, [0, 1]);
    if (merge.code !== 0) {
      const unresolved = await runGoalGit(clone, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', '--diff-filter=U', '-z'], 8 * 1024 * 1024, signal);
      if (unresolved.truncated) throw new Error('Conflict file list exceeds the complete-output limit');
      const conflicts = unresolved.output.toString('utf8').split('\0').filter(Boolean);
      if (conflicts.length === 0) throw new Error(`Git merge failed without conflict files: ${merge.output.toString('utf8')}`);
      await goalGitText(clone, ['merge', '--abort'], signal);
      return { status: 'conflict', conflicts };
    }
    const sha = await goalGitText(clone, ['rev-parse', 'HEAD'], signal);
    await goalGitText(cwd, ['fetch', '--no-tags', '--no-write-fetch-head', '--', clone, sha], signal);
    const verifyCheckout = () => {
      const checkedOut = checkedOutGoalWorktrees(readGoalWorktreePorcelainSync(cwd, env), targetBranch);
      if (checkedOut.length > 0) throw new GoalMergeTargetCheckedOut(checkedOut);
    };
    return await saveMerge(cwd, targetBranch, targetSha, sha, env, signal, save,
      { ref: integrationRef, previousSha: previousIntegrationSha, verifyCheckout });
  } finally {
    try {
      await rm(temporary, { recursive: true, force: true });
    } catch (error) {
      // cleanup の失敗で、保存・返却する Git の結果を失わないようにする。
      log.warn('Failed to remove temporary goal merge directory', { path: temporary, error: String(error) });
    }
  }
}
