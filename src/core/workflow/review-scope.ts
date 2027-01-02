/**
 * タスクのレビュースコープ（このタスクの変更対象ファイル集合）の算出と提示。
 *
 * ## 作業ツリー計算（cwd 由来）
 *
 * 次の和集合である。レビューが走る時点でタスクの変更が既にブランチへ
 * コミット済みの構成では HEAD との差分が空になり、コミット済み範囲を
 * 含めないとレビュアーから変更が見えない。これはブランチレビュー、
 * エージェント自身がコミットするワークフロー、ベンチのチェックポイント
 * コミット、worktree クローンの自動コミット後の再レビューで発生する。
 * - base コミット..HEAD のコミット済み変更
 * - index の staged 差分と working tree の unstaged 差分（削除を含む）
 * - untracked ファイル（ignored を除く）
 * - tracked submodule のパス（子の dirty 判定を安全に行えないため保守的に含める）
 *
 * この作業ツリー計算はレビュー対象の一貫した範囲を決めるために共有する。
 *
 * ## PR スコープ（指示注入側だけの拡張）
 *
 * prContext を持つ実行では、PR の diff range `base...head` と未コミット変更・
 * 未追跡ファイルの和集合を提示する。推定 base からのコミット済み変更を足すと、
 * 同期で取り込んだ base 側の変更まで含まれるため、PR の明示 base を使う。
 * diff ref がなければ現在の HEAD、指定があれば PR の head ブランチ上では現在の HEAD、
 * それ以外では headDiffRef を使う。`--pr` は
 * 「PR のレビューコメントを取り込んで修正する」フローであり、同じ実行の中で
 * 作業ツリーが変更される。かつ headDiffRef はコミット済みしか映さず
 * auto-commit はワークフロー完了後なので、PR diff range だけでは
 * 修正→再レビューのループでレビュアーが修正前の姿を渡される。
 *
 * この計算はレビュアー指示への注入だけの拡張である。snapshot.ts は
 * cwd の作業ツリーを記録するため prContext を受け取らず、ローカルに
 * materialize されていない PR 側のパスは含めない。
 */

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import type { Language } from '../models/types.js';
import { loadTemplate } from '../../shared/prompts/index.js';
import { parseGitNulPaths as parseNulPaths } from '../../shared/utils/gitNulPaths.js';
import { escapeTemplateChars } from '#faceted-prompting';
import {
  toCloneBaseRef,
  toLocalBranchRef,
  toPullRequestBaseRef,
  toRemoteTrackingBranchRef,
} from '../../shared/utils/gitBranchValidation.js';
import { resolveMergeBase } from '../../infra/task/branchBaseCandidateResolver.js';
import { resolveBranchEntryPointFromReflog } from '../../infra/task/branchEntryPointResolver.js';
import { detectDefaultBranch } from '../../infra/task/branchList.js';
import { getCurrentBranch } from '../../infra/task/git.js';
import { buildReviewGitEnvironment } from '../../infra/task/review-git-environment.js';
import type { PullRequestContext } from './pr-context.js';
import { excludeProgressNotesPaths } from './progress-notes.js';

const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** プロンプト肥大を防ぐ表示上限。超過分は残件数を明示して省略する。 */
export const REVIEW_SCOPE_MAX_LISTED_PATHS = 200;

const DETACHED_HEAD_BRANCH = 'HEAD';
const MISSING_REF_EXIT_STATUS = 1;

export type ReviewScopeBaseRange =
  /** cwd が git リポジトリではない。 */
  | { readonly kind: 'not_a_git_repository' }
  /** base コミットが確定し、そこから HEAD までのコミット済み変更を含む。 */
  | { readonly kind: 'branch_base'; readonly baseCommit: string }
  /** 現在のブランチが base ブランチそのもの。タスク由来のコミット範囲は存在しない。 */
  | { readonly kind: 'base_branch_head' }
  /** コミットがまだ1つもないリポジトリ。 */
  | { readonly kind: 'no_commits' }
  /** base を特定できなかった。コミット済み変更は一覧に含まれない。 */
  | { readonly kind: 'unresolved'; readonly reason: string };

export interface ReviewScopeDiffRange {
  readonly baseDiffRef: string;
  readonly headDiffRef: string;
}

export type ReviewScopeSource =
  | { readonly kind: 'working_tree'; readonly baseRange: ReviewScopeBaseRange }
  | {
    readonly kind: 'pull_request';
    readonly prNumber: number;
    /** ローカルに materialize された PR の diff range。未 materialize なら undefined。 */
    readonly diffRange?: ReviewScopeDiffRange;
    /** 未コミット変更・未追跡ファイルが paths へ寄与したか。 */
    readonly includesWorkingTree: boolean;
    readonly baseRange: ReviewScopeBaseRange;
  };

export type TaskReviewScope =
  | { readonly kind: 'not_a_git_repository' }
  | {
    readonly kind: 'collected';
    readonly repositoryRoot: string;
    /** 重複排除・ソート済みのリポジトリ相対パス。 */
    readonly paths: readonly string[];
    readonly source: ReviewScopeSource;
    /** Alternate index resolved relative to the original caller, if set. */
    readonly gitIndexFile?: string;
  };

/** A missing source can be skipped only when Git reports a deletion in this scope. */
export function readTaskReviewScopeDeletedPaths(scope: Extract<TaskReviewScope, { kind: 'collected' }>): Set<string> {
  const { repositoryRoot, source } = scope;
  const env = buildReviewGitEnvironment(repositoryRoot);
  if (scope.gitIndexFile !== undefined) env.GIT_INDEX_FILE = scope.gitIndexFile;
  const readDeleted = (...range: string[]): string[] => parseNulPaths(
    runGit(repositoryRoot, [
      'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--no-renames',
      '--diff-filter=D', '--name-only', '-z', ...range, '--',
    ], env),
    'git diff --diff-filter=D',
  );
  const deleted = new Set([...readDeleted(), ...readDeleted('--cached')]);
  if (source.kind === 'working_tree' && source.baseRange.kind === 'branch_base') {
    for (const path of readDeleted('--cached', source.baseRange.baseCommit)) deleted.add(path);
  }
  if (source.kind === 'pull_request' && source.diffRange !== undefined) {
    const { baseDiffRef, headDiffRef } = source.diffRange;
    const rangeDeletions = readDeleted(`${baseDiffRef}...${headDiffRef}`);
    if (rangeDeletions.length > 0) {
      // A PR deletion can still be tracked in a different local checkout.
      const indexed = new Set(parseNulPaths(
        runGit(repositoryRoot, ['ls-files', '--cached', '-z'], env),
        'git ls-files --cached',
      ));
      for (const path of rangeDeletions) {
        if (!indexed.has(path)) deleted.add(path);
      }
    }
  }
  return deleted;
}

/** Resolve the base once so source comparison and its proof refer to the same tree. */
export function resolveTaskReviewComparison(scope: Extract<TaskReviewScope, { kind: 'collected' }>): {
  readonly baseCommit: string | null;
  readBaseFile(path: string): Buffer | undefined;
} {
  const { repositoryRoot, source } = scope;
  const env = buildReviewGitEnvironment(repositoryRoot);
  if (scope.gitIndexFile !== undefined) env.GIT_INDEX_FILE = scope.gitIndexFile;

  let baseCommit: string | null;
  if (source.kind === 'pull_request') {
    if (source.diffRange === undefined) throw new Error('Task review diff range is unavailable');
    const { baseDiffRef, headDiffRef } = source.diffRange;
    baseCommit = runGit(repositoryRoot, ['merge-base', '--', baseDiffRef, headDiffRef], env).toString('utf8').trim();
  } else if (source.baseRange.kind === 'no_commits') {
    baseCommit = null;
  } else {
    const range = source.baseRange;
    if (range.kind !== 'branch_base' && range.kind !== 'base_branch_head') {
      throw new Error('Task review base is unavailable');
    }
    const base = range.kind === 'branch_base' ? range.baseCommit : 'HEAD';
    baseCommit = runGit(repositoryRoot, ['rev-parse', '--verify', '--end-of-options', `${base}^{commit}`], env)
      .toString('utf8').trim();
  }

  return {
    baseCommit,
    readBaseFile(path) {
      if (baseCommit === null) return undefined;
      const entry = runGit(repositoryRoot, ['ls-tree', '--full-tree', '-z', baseCommit, '--', path], env).toString('utf8');
      if (entry === '') return undefined;
      const header = /^(\d{6}) (blob|tree|commit) ([0-9a-f]+)\t/u.exec(entry);
      if (header === null) throw new Error('Malformed Git tree entry for task review');
      const [, mode, , object] = header;
      if (mode !== '100644' && mode !== '100755') return undefined;
      return runGit(repositoryRoot, ['cat-file', 'blob', object!], env);
    },
  };
}

export interface TaskReviewScopeInput {
  readonly cwd: string;
  /** Only this run's progress notes are excluded, not other reports or runs. */
  readonly reportDir?: string;
  /** 境界で一度だけ解決した base。 */
  readonly baseRange: ReviewScopeBaseRange;
  /** PR 由来の実行のみ設定される。PR の累積差分と未コミット変更・未追跡を対象とする。 */
  readonly prContext?: PullRequestContext;
  /**
   * 同一瞬間に読んだ untracked を共有するための注入口。snapshot.ts は
   * inventory と changedPaths の由来を同じ読み取りへ揃えるために渡す。
   */
  readonly untracked?: readonly string[];
}

function runGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): Buffer {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    maxBuffer: GIT_MAX_BUFFER,
  });
}

/**
 * git の終了コードを返す。spawn 失敗（git 未インストール等）は述語へ潰さず送出する。
 * 「コマンドを実行できなかった」と「git が false を返した」は別の事実である。
 */
function gitExitStatus(cwd: string, args: string[], env: NodeJS.ProcessEnv): number {
  try {
    runGit(cwd, args, env);
    return 0;
  } catch (cause) {
    const status = (cause as { status?: unknown }).status;
    if (typeof status !== 'number') {
      throw cause;
    }
    return status;
  }
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw cause;
  }
}

function isGitRepository(cwd: string, env: NodeJS.ProcessEnv): boolean {
  try {
    runGit(cwd, ['rev-parse', '--git-dir'], env);
    return true;
  } catch (cause) {
    const error = cause as { status?: unknown; stderr?: Buffer | string };
    const diagnostic = error.stderr?.toString().trim();
    // Git uses exit 128 for both discovery failure and operational errors.
    // Only its C-locale discovery diagnostics mean that review may run without Git.
    if (error.status === 128 && (diagnostic === 'fatal: not a git repository (or any of the parent directories): .git'
      || /^fatal: not a git repository \(or any parent up to mount point [^\n]+\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.$/.test(diagnostic ?? ''))) {
      return false;
    }
    throw cause;
  }
}

function refExists(cwd: string, ref: string, env: NodeJS.ProcessEnv): boolean {
  const status = gitExitStatus(cwd, ['rev-parse', '--verify', '--quiet', ref], env);
  if (status === 0) {
    return true;
  }
  if (status === MISSING_REF_EXIT_STATUS) {
    return false;
  }
  throw new Error(`git rev-parse --verify ${ref} failed with exit status ${status}`);
}

function sortedUnique(paths: readonly string[]): string[] {
  return [...new Set(paths)].sort();
}

type AncestryCheck = 'ancestor' | 'not_ancestor' | 'undetermined';

/**
 * 0 / 1 以外（オブジェクト喪失による 128 など）は「判定不能」として扱う。
 * base の絞り込みは最適化であり、ここで実行を止める価値はない。
 * base 解決全体の fail-fast（ref 検証・HEAD 検証）はそのまま維持している。
 */
function checkAncestry(cwd: string, ancestor: string, descendant: string, env: NodeJS.ProcessEnv): AncestryCheck {
  const status = gitExitStatus(cwd, ['merge-base', '--is-ancestor', ancestor, descendant], env);
  if (status === 0) {
    return 'ancestor';
  }
  return status === MISSING_REF_EXIT_STATUS ? 'not_ancestor' : 'undetermined';
}

/**
 * 両方が取れたときは、merge-base が reflog の分岐点の祖先と確認できる場合だけ
 * reflog の分岐点を採る。それ以外は、HEAD との共通祖先であることが保証されている
 * merge-base を採る。コミット日時の前後ではなく、祖先関係で選択する。
 */
function pickNarrowerBase(cwd: string, reflogBase: string, mergeBase: string, env: NodeJS.ProcessEnv): string {
  return checkAncestry(cwd, mergeBase, reflogBase, env) === 'ancestor' ? reflogBase : mergeBase;
}

/**
 * merge-base の相手となる ref を選ぶ。TAKT がクローンへ materialize した base ref を
 * 優先し、無ければ検出した default branch を使う。origin remote を削除したクローンでは
 * ローカルに base ブランチが残らないため、この候補列が必要になる。
 * 新規タスクの保存済み基点は、この候補探索より先に直接使用する。
 * 既存ブランチをそのまま clone する resume 経路では候補が存在しないことがあり、
 * その場合は reflog へ、それも無ければ unresolved になる（docs に制約として記載）。
 */
function resolveBaseRefCandidate(
  cwd: string,
  branch: string,
  defaultBranch: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const candidates = [toPullRequestBaseRef(branch), defaultBranch];
  return candidates.find((ref) => refExists(cwd, ref, env));
}

function resolveMergeBaseCommit(
  cwd: string,
  branch: string,
  defaultBranch: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const baseRef = resolveBaseRefCandidate(cwd, branch, defaultBranch, env);
  if (baseRef === undefined) {
    return undefined;
  }
  try {
    const commit = resolveMergeBase(cwd, baseRef, branch, env);
    return commit.length === 0 ? undefined : commit;
  } catch (cause) {
    // 共通祖先が無い（履歴が独立している）と merge-base は非ゼロ終了する。
    // spawn 失敗はここでも潰さず送出する。
    if (typeof (cause as { status?: unknown }).status !== 'number') {
      throw cause;
    }
    return undefined;
  }
}

/**
 * base の解決。ref 候補の列挙と merge-base 計算を伴うため、ラン境界で一度だけ
 * 実行して保持する（createTaskReviewScopeResolver）。
 */
export function resolveReviewScopeBaseRange(cwd: string): ReviewScopeBaseRange {
  // spawnSync は「git が無い」場合も「cwd が無い」場合も同じ ENOENT を返す。
  // 存在しないディレクトリを先に弾いておくことで、残る ENOENT を git 未導入として
  // 送出できる（実行できなかった事実を not_a_git_repository へ潰さない）。
  if (!isExistingDirectory(cwd)) {
    return { kind: 'not_a_git_repository' };
  }
  const env = buildReviewGitEnvironment(cwd);
  if (!isGitRepository(cwd, env)) {
    return { kind: 'not_a_git_repository' };
  }
  const headStatus = gitExitStatus(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'], env);
  if (headStatus === MISSING_REF_EXIT_STATUS) {
    return { kind: 'no_commits' };
  }
  if (headStatus !== 0) {
    throw new Error(`git rev-parse --verify HEAD failed with exit status ${headStatus}`);
  }

  const branch = getCurrentBranch(cwd, env);
  if (branch === DETACHED_HEAD_BRANCH) {
    return { kind: 'unresolved', reason: 'HEAD is detached' };
  }

  const cloneBaseRef = toCloneBaseRef(branch);
  if (refExists(cwd, cloneBaseRef, env)) {
    const baseCommit = runGit(cwd, ['rev-parse', `${cloneBaseRef}^{commit}`], env).toString('utf8').trim();
    return { kind: 'branch_base', baseCommit };
  }

  const defaultBranch = detectDefaultBranch(cwd, env);
  if (branch === defaultBranch) {
    return { kind: 'base_branch_head' };
  }

  const mergeBase = resolveMergeBaseCommit(cwd, branch, defaultBranch, env);
  const reflogBase = resolveBranchEntryPointFromReflog(cwd, branch, env)?.baseCommit;
  if (mergeBase !== undefined && reflogBase !== undefined) {
    return { kind: 'branch_base', baseCommit: pickNarrowerBase(cwd, reflogBase, mergeBase, env) };
  }
  if (mergeBase !== undefined) {
    return { kind: 'branch_base', baseCommit: mergeBase };
  }
  if (reflogBase !== undefined) {
    return { kind: 'branch_base', baseCommit: reflogBase };
  }
  // 作成記録を確認できる場合だけ、コミット前の既存cloneを扱う。
  try {
    const entries = runGit(cwd, ['reflog', 'show', '--format=%H%x00%gs', toLocalBranchRef(branch)], env)
      .toString('utf8').trimEnd().split('\n');
    const creation = entries.at(-1)!;
    const separator = creation.indexOf('\0');
    if (separator !== -1 && creation.slice(separator + 1).startsWith('branch: Created from ')) {
      const creationCommit = creation.slice(0, separator);
      const headCommit = runGit(cwd, ['rev-parse', 'HEAD'], env).toString('utf8').trim();
      if (creationCommit === headCommit) {
        return { kind: 'branch_base', baseCommit: creationCommit };
      }
    }
  } catch (cause) {
    if (typeof (cause as { status?: unknown }).status !== 'number') throw cause;
  }
  return {
    kind: 'unresolved',
    reason: `no base ref for ${branch} and no branch entry point in the reflog`,
  };
}

function readUntrackedPaths(cwd: string, env: NodeJS.ProcessEnv): string[] {
  return parseNulPaths(
    runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], env),
    'git ls-files --others',
  );
}

function readTrackedSubmodulePaths(cwd: string, env: NodeJS.ProcessEnv): string[] {
  const entries = parseNulPaths(runGit(cwd, ['ls-files', '--stage', '-z'], env), 'git ls-files --stage');
  return entries.flatMap((entry) => {
    if (!entry.startsWith('160000 ')) return [];
    const separator = entry.indexOf('\t');
    if (separator === -1 || separator === entry.length - 1) {
      throw new Error('git ls-files --stage: gitlink entry is missing its path');
    }
    return [entry.slice(separator + 1)];
  });
}

function collectUncommittedPaths(
  cwd: string,
  untracked: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] {
  // --cached also works before the first commit, comparing with the empty tree.
  const staged = parseNulPaths(
    runGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--cached', '--name-only', '-z', '--'], env),
    'git diff --cached --name-only',
  );
  const unstaged = parseNulPaths(
    runGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--name-only', '-z', '--'], env),
    'git diff --name-only',
  );
  // Dirty checks can run child clean filters that the parent's safe environment does not disable.
  const submodules = readTrackedSubmodulePaths(cwd, env);
  return sortedUnique([...staged, ...unstaged, ...untracked, ...submodules]);
}

function collectWorkingTreePaths(
  cwd: string,
  baseRange: ReviewScopeBaseRange,
  untracked: readonly string[],
  env: NodeJS.ProcessEnv,
): string[] {
  const workingTree = collectUncommittedPaths(cwd, untracked, env);
  const committed = baseRange.kind === 'branch_base'
    ? parseNulPaths(
      runGit(cwd, ['diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=dirty', '--name-only', '-z', baseRange.baseCommit, 'HEAD', '--'], env),
      'git diff --name-only <base> HEAD',
    )
    : [];

  return sortedUnique([...committed, ...workingTree]);
}

function resolvePullRequestBaseBranchRef(
  cwd: string,
  branch: string,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const candidates = [toRemoteTrackingBranchRef(branch), toLocalBranchRef(branch)];
  return candidates.find((ref) => refExists(cwd, ref, env));
}

function materializedDiffRange(
  cwd: string,
  prContext: PullRequestContext,
  env: NodeJS.ProcessEnv,
): ReviewScopeDiffRange | undefined {
  // --skip-git では detached HEAD や別名ブランチにコミットした修正も対象にする。
  const baseDiffRef = prContext.baseDiffRef ?? resolvePullRequestBaseBranchRef(cwd, prContext.baseBranch, env);
  const effectiveHeadDiffRef = getCurrentBranch(cwd, env) === prContext.headBranch
    ? 'HEAD' : prContext.headDiffRef ?? 'HEAD';
  if (baseDiffRef === undefined) {
    return undefined;
  }
  // PR context can originate in another checkout; its refs need not exist here.
  // Do not substitute a different range when the recorded range is unavailable.
  if (!refExists(cwd, `${baseDiffRef}^{commit}`, env) || !refExists(cwd, `${effectiveHeadDiffRef}^{commit}`, env)) {
    return undefined;
  }
  return {
    baseDiffRef,
    headDiffRef: effectiveHeadDiffRef,
  };
}

/**
 * PR の累積差分と、未コミット変更・未追跡ファイルの和集合。
 * `--pr` は修正を伴うフローなので、同じ実行で作られた変更も対象に含める。
 */
function collectPullRequestScope(
  cwd: string,
  prContext: PullRequestContext,
  baseRange: ReviewScopeBaseRange,
  workingTreePaths: readonly string[],
  env: NodeJS.ProcessEnv,
): TaskReviewScope {
  const diffRange = materializedDiffRange(cwd, prContext, env);
  const pullRequestPaths = diffRange === undefined
    ? []
    : parseNulPaths(
      runGit(cwd, [
        'diff',
        '--no-ext-diff',
        '--no-textconv',
        '--ignore-submodules=dirty',
        '--name-only',
        '-z',
        `${diffRange.baseDiffRef}...${diffRange.headDiffRef}`,
        '--',
      ], env),
      'git diff --name-only <base>...<head>',
    );

  return {
    kind: 'collected',
    repositoryRoot: cwd,
    paths: sortedUnique([...pullRequestPaths, ...workingTreePaths]),
    source: {
      kind: 'pull_request',
      prNumber: prContext.prNumber,
      ...(diffRange === undefined ? {} : { diffRange }),
      includesWorkingTree: workingTreePaths.length > 0,
      baseRange,
    },
  };
}

/** 解決済みの base を受け取り、変更対象ファイル集合を算出する。 */
export function collectTaskReviewScope(input: TaskReviewScopeInput): TaskReviewScope {
  if (input.baseRange.kind === 'not_a_git_repository') {
    return { kind: 'not_a_git_repository' };
  }
  const env = buildReviewGitEnvironment(input.cwd);
  const repositoryRoot = runGit(input.cwd, ['rev-parse', '--show-toplevel'], env).toString('utf8').replace(/\n$/, '');
  const index = env.GIT_INDEX_FILE === undefined ? {} : { gitIndexFile: env.GIT_INDEX_FILE };
  const excludeOutputs = (paths: readonly string[]): string[] => input.reportDir === undefined
    ? [...paths] : excludeProgressNotesPaths(paths, repositoryRoot, input.reportDir);
  const untracked = excludeOutputs(input.untracked ?? readUntrackedPaths(repositoryRoot, env));
  if (input.prContext !== undefined) {
    const workingTreePaths = excludeOutputs(collectUncommittedPaths(repositoryRoot, untracked, env));
    const scope = collectPullRequestScope(repositoryRoot, input.prContext, input.baseRange, workingTreePaths, env);
    return scope.kind === 'collected' ? { ...scope, ...index, paths: excludeOutputs(scope.paths) } : scope;
  }
  const workingTreePaths = excludeOutputs(collectWorkingTreePaths(repositoryRoot, input.baseRange, untracked, env));
  return {
    kind: 'collected',
    repositoryRoot,
    ...index,
    paths: workingTreePaths,
    source: { kind: 'working_tree', baseRange: input.baseRange },
  };
}

/**
 * ラン中に別の kind へ遷移し得る base はキャッシュしない。
 * `no_commits` は初コミットで `branch_base` / `base_branch_head` へ、
 * `not_a_git_repository` は `git init` や worktree 生成で、
 * `base_branch_head` はブランチ切り替えで変わる。特に `no_commits` を
 * 保持すると初コミット後にトラッキング済み変更が恒久的に見えなくなる。
 * `branch_base`（分岐点は動かない）と `unresolved`（手がかりが無い状態は
 * ラン中に回復しない）だけを保持し、ref 走査の再実行を避ける。
 */
function isStableBaseRange(baseRange: ReviewScopeBaseRange): boolean {
  return baseRange.kind === 'branch_base' || baseRange.kind === 'unresolved';
}

/**
 * ラン境界で作る解決器。分岐点はラン中に動かないので cwd ごとに保持し、
 * 作業ツリーは動くので毎回読み直す。
 */
export function createTaskReviewScopeResolver(deps: {
  readonly getCwd: () => string;
  readonly getPrContext: () => PullRequestContext | undefined;
  readonly getReportDir?: () => string;
}): () => TaskReviewScope {
  const stableBaseRangeByCwd = new Map<string, ReviewScopeBaseRange>();
  return () => {
    const cwd = deps.getCwd();
    const cached = stableBaseRangeByCwd.get(cwd);
    const baseRange = cached ?? resolveReviewScopeBaseRange(cwd);
    if (cached === undefined && isStableBaseRange(baseRange)) {
      stableBaseRangeByCwd.set(cwd, baseRange);
    }
    const prContext = deps.getPrContext();
    return collectTaskReviewScope({
      cwd,
      baseRange,
      reportDir: deps.getReportDir?.(),
      ...(prContext === undefined ? {} : { prContext }),
    });
  };
}

type ReviewScopeTemplateVars = Record<string, string | boolean | null>;

function buildPathVars(paths: readonly string[]): ReviewScopeTemplateVars {
  if (paths.length === 0) {
    return { noPaths: true };
  }
  const listed = paths.slice(0, REVIEW_SCOPE_MAX_LISTED_PATHS);
  const omittedCount = paths.length - listed.length;
  return {
    hasPaths: true,
    totalCount: String(paths.length),
    pathList: escapeTemplateChars(listed.map((path) => `- ${path}`).join('\n')),
    hasOmitted: omittedCount > 0,
    shownCount: String(listed.length),
    omittedCount: String(omittedCount),
  };
}

function buildBaseRangeVars(baseRange: ReviewScopeBaseRange): ReviewScopeTemplateVars {
  switch (baseRange.kind) {
    case 'not_a_git_repository':
      return { notRepository: true };
    case 'branch_base':
      return {
        isBranchBase: true,
        baseCommit: escapeTemplateChars(baseRange.baseCommit.slice(0, 12)),
      };
    case 'base_branch_head':
      return { isBaseBranchHead: true };
    case 'no_commits':
      return { isNoCommits: true };
    case 'unresolved':
      return {
        isBaseUnresolved: true,
        baseUnresolvedReason: escapeTemplateChars(baseRange.reason),
      };
  }
}

function buildSourceVars(source: ReviewScopeSource): ReviewScopeTemplateVars {
  if (source.kind !== 'pull_request') {
    return buildBaseRangeVars(source.baseRange);
  }
  const prNumber = String(source.prNumber);
  if (source.diffRange === undefined) {
    return { isPullRequestWithoutDiffRange: true, prNumber };
  }
  return {
    isPullRequest: true,
    prNumber,
    diffRange: escapeTemplateChars(
      `${source.diffRange.baseDiffRef}...${source.diffRange.headDiffRef}`,
    ),
    ...(source.includesWorkingTree ? { includesWorkingTree: true } : { noWorkingTreeChange: true }),
  };
}

function buildScopeVars(scope: TaskReviewScope | undefined): ReviewScopeTemplateVars {
  if (scope === undefined) {
    return { notComputed: true };
  }
  if (scope.kind === 'not_a_git_repository') {
    return { notRepository: true };
  }
  return { ...buildPathVars(scope.paths), ...buildSourceVars(scope.source) };
}

/**
 * {review_scope} の本文を組み立てる。
 * スコープが得られない場合も、その事実を述べる文言に解決する（空文字にしない）。
 */
export function renderTaskReviewScope(
  scope: TaskReviewScope | undefined,
  language: Language,
): string {
  return loadTemplate('parts/review_scope', language, buildScopeVars(scope)).trim();
}
