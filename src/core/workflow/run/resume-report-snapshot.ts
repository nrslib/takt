/**
 * Resume 時の run artifact（reports/）継承 — manifest 付きスナップショット。
 *
 * resume は新しい run slug/dir を作るが、{report:X} は現 run の reportDir への
 * 単純パス置換のため、abort 前に旧 run が生成したレポートを引き継がないと
 * producer 実行後の resume で consumer の参照が必ず壊れる（v3-r4 の resume
 * 境界バグ）。ここでは旧 run の workflow 成果物全体を新 run の reports/
 * として原子的に継承する。writer の lock・履歴を保持する
 * `.takt-report-internal/` は実行記録と固定版だけを継承し、lockや旧writer履歴は除外する。
 *
 * 重要なポイント:
 * - workflow成果物の選択コピーはしない。静的解析では workflow_call / loop
 *   judge / 動的 facet の参照を把握しきれないため、内部名前空間を除く全体を
 *   コピーする。
 * - 祖先探索・fallback はしない。常に source_run_slug の直接の親のみ。
 * - 配下の symlink・非通常ファイルは記録して除外し、run 外 path は拒否。target reports/ が既に非空なら
 *   fail-fast。失敗時は一時成果物を除去し、半端な reports/ を公開しない。
 * - 公開 workflow 成果物のファイル一覧と hash の SSOT は manifest
 *   （resume-artifacts.json）。meta.json からは manifest への参照のみ。
 * - **公開は単一 rename に集約する（atomic publication requirement）**: manifest は staged
 *   reports の内側（reports/resume-artifacts.json、予約名）に置き、一時領域で
 *   全部完成させてから reports の rename 1回だけで公開する。ロールバックという
 *   概念が存在しないため、並行 resume の勝者破壊もロールバック失敗による
 *   中途半端な状態も原理的に起きない。予約名は次回 resume のコピーから除外する
 *   （継承 manifest は新 manifest に置き換わる）。
 */

import { randomUUID, webcrypto } from 'node:crypto';
import { lstat, mkdtemp, readdir, unlink } from 'node:fs/promises';
import {
  lstatSync,
  type Stats,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createLogger, getErrorMessage, isValidReportDirName } from '../../../shared/utils/index.js';
import { readRegularFileNoFollow, type PrivateDirectoryReadSnapshot } from '../../../shared/utils/private-file.js';
import {
  assertPrivateDirectoryReadSnapshotAsync,
  capturePrivateDirectoryReadSnapshotAsync,
  readRegularFileNoFollowAsync,
  ensurePrivateDirectoryAsync,
  publishPrivateDirectoryAsync,
  removePrivateDirectoryAsync,
  writePrivateFileWithModeAsync,
  lstatOrUndefinedAsync,
} from '../../../shared/utils/private-file-async.js';
import { buildRunPaths, buildRunPathsFromRunsDirectory } from './run-paths.js';
import { classifyResumeReportConsumerKey } from './resume-report-consumer.js';

const log = createLogger('resume-report-snapshot');

// reports/ 直下の予約名（単一情報源は core/models/reserved-report-names.ts）。
// 継承 manifest はスナップショットの一部として reports 内に置かれ、次回 resume
// のスナップショットコピーからは除外される。予約名は出力契約 / report-writer /
// {report:X} リゾルバ / doctor の全境界で拒否されるため、正当な同名レポートは
// 存在し得ない（除外の無条件性と整合する）。
export { RESUME_ARTIFACTS_FILE_NAME } from '../../models/reserved-report-names.js';
import {
  classifyReportRelativePath,
  RESUME_ARTIFACTS_FILE_NAME,
  REPORT_INTERNAL_NAMESPACE,
  REPORT_EXECUTIONS_DIRECTORY,
  RESUME_REPORT_STAGING_PREFIX,
} from '../../models/reserved-report-names.js';

export interface ResumeReportSnapshotFileEntry {
  /** reports/ からの相対パス（POSIX 区切り） */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ResumeReportSnapshotReferenceEntry {
  readonly reference: string;
  readonly path: string;
}

export interface ResumeReportSnapshotConsumerEntry {
  readonly consumerKey: string;
  readonly reportDirectories: readonly string[];
  readonly references: readonly ResumeReportSnapshotReferenceEntry[];
}

interface ResumeReportSnapshotSkippedEntry {
  readonly path: string;
  readonly reason: 'symlink' | 'non_regular';
}

export interface ResumeReportSnapshotManifest {
  readonly version: 1 | 2;
  readonly sourceRunSlug: string;
  readonly targetRunSlug: string;
  readonly createdAt: string;
  readonly files: readonly ResumeReportSnapshotFileEntry[];
  readonly skippedEntries?: readonly ResumeReportSnapshotSkippedEntry[];
  readonly resumeReportConsumers?: readonly ResumeReportSnapshotConsumerEntry[];
}

export interface InheritResumeReportSnapshotOptions {
  /** .takt/runs が存在するディレクトリ（実行 cwd） */
  readonly cwd: string;
  /** Central execution may own the runs directory outside project cwd. */
  readonly runsDirectory?: string;
  readonly sourceRunSlug: string;
  readonly targetRunSlug: string;
  readonly resumeReportConsumers?: readonly ResumeReportSnapshotConsumerEntry[];
}

export class ResumeReportSnapshotSourceError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ResumeReportSnapshotSourceError';
  }
}

const MANIFEST_V1_KEYS = new Set(['version', 'sourceRunSlug', 'targetRunSlug', 'createdAt', 'files']);
const MANIFEST_V2_KEYS = new Set([
  'version',
  'sourceRunSlug',
  'targetRunSlug',
  'createdAt',
  'files',
  'skippedEntries',
  'resumeReportConsumers',
]);
const MANIFEST_FILE_KEYS = new Set(['path', 'size', 'sha256']);
const MANIFEST_SKIPPED_ENTRY_KEYS = new Set(['path', 'reason']);
const MANIFEST_CONSUMER_KEYS = new Set(['consumerKey', 'reportDirectories', 'references']);
const MANIFEST_REFERENCE_KEYS = new Set(['reference', 'path']);
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

function assertManifestMetadata(
  sourceRunSlug: string,
  targetRunSlug: string,
  createdAt: string,
): void {
  if (sourceRunSlug === targetRunSlug) {
    throw new Error('Resume report snapshot: manifest sourceRunSlug and targetRunSlug must differ');
  }
  const timestamp = new Date(createdAt);
  if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== createdAt) {
    throw new Error('Resume report snapshot: manifest createdAt must be a canonical ISO timestamp');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function isValidManifestPath(value: string): boolean {
  const classification = classifyReportRelativePath(value);
  return classification.kind === 'public'
    && classification.normalizedPath === value;
}

function isValidManifestDirectory(value: string): boolean {
  return value === '' || isValidManifestPath(`${value}/report.md`);
}

function parseResumeReportConsumers(
  value: unknown,
  filePaths: ReadonlySet<string>,
): readonly ResumeReportSnapshotConsumerEntry[] {
  if (!Array.isArray(value)) {
    throw new Error('Resume report snapshot: manifest resumeReportConsumers must be an array');
  }
  const seenConsumers = new Set<string>();
  return value.flatMap((entry, consumerIndex): ResumeReportSnapshotConsumerEntry[] => {
    if (!isRecord(entry) || !hasOnlyKeys(entry, MANIFEST_CONSUMER_KEYS)) {
      throw new Error(`Resume report snapshot: manifest resumeReportConsumers[${consumerIndex}] has an invalid shape`);
    }
    const keyKind = typeof entry.consumerKey === 'string'
      ? classifyResumeReportConsumerKey(entry.consumerKey)
      : 'invalid';
    if (keyKind === 'invalid' || typeof entry.consumerKey !== 'string') {
      throw new Error(`Resume report snapshot: manifest resumeReportConsumers[${consumerIndex}].consumerKey is invalid`);
    }
    if (seenConsumers.has(entry.consumerKey)) {
      throw new Error(`Resume report snapshot: manifest contains a duplicate report consumer "${entry.consumerKey}"`);
    }
    if (!Array.isArray(entry.reportDirectories)
      || entry.reportDirectories.some((directory) => typeof directory !== 'string' || !isValidManifestDirectory(directory))) {
      throw new Error(`Resume report snapshot: manifest resumeReportConsumers[${consumerIndex}].reportDirectories is invalid`);
    }
    if (!Array.isArray(entry.references)) {
      throw new Error(`Resume report snapshot: manifest resumeReportConsumers[${consumerIndex}].references must be an array`);
    }
    const seenReferences = new Set<string>();
    const references = entry.references.map((referenceEntry, referenceIndex): ResumeReportSnapshotReferenceEntry => {
      if (!isRecord(referenceEntry) || !hasOnlyKeys(referenceEntry, MANIFEST_REFERENCE_KEYS)) {
        throw new Error(
          `Resume report snapshot: manifest resumeReportConsumers[${consumerIndex}].references[${referenceIndex}] has an invalid shape`,
        );
      }
      if (typeof referenceEntry.reference !== 'string' || referenceEntry.reference.length === 0) {
        throw new Error(
          `Resume report snapshot: manifest resumeReportConsumers[${consumerIndex}].references[${referenceIndex}].reference is invalid`,
        );
      }
      if (typeof referenceEntry.path !== 'string' || !filePaths.has(referenceEntry.path)) {
        throw new Error(
          `Resume report snapshot: manifest resumeReportConsumers[${consumerIndex}].references[${referenceIndex}].path is invalid`,
        );
      }
      if (seenReferences.has(referenceEntry.reference)) {
        throw new Error(
          `Resume report snapshot: manifest report consumer contains a duplicate reference "${referenceEntry.reference}"`,
        );
      }
      seenReferences.add(referenceEntry.reference);
      return { reference: referenceEntry.reference, path: referenceEntry.path };
    });
    seenConsumers.add(entry.consumerKey);
    if (keyKind === 'legacy') {
      log.warn('Ignoring inherited report consumer without call instances', { consumerKey: entry.consumerKey });
      return [];
    }
    return [{
      consumerKey: entry.consumerKey,
      reportDirectories: [...new Set(entry.reportDirectories)],
      references,
    }];
  });
}

function parseResumeReportSnapshotManifest(value: unknown, targetRunSlug: string): ResumeReportSnapshotManifest {
  if (!isRecord(value)) {
    throw new Error('Resume report snapshot: manifest must be an object with only the documented fields');
  }
  if (value.version !== 1 && value.version !== 2) {
    throw new Error('Resume report snapshot: manifest version must be 1 or 2');
  }
  const allowedKeys = value.version === 1 ? MANIFEST_V1_KEYS : MANIFEST_V2_KEYS;
  if (!hasOnlyKeys(value, allowedKeys)) {
    throw new Error('Resume report snapshot: manifest must be an object with only the documented fields');
  }
  if (typeof value.sourceRunSlug !== 'string' || !isValidReportDirName(value.sourceRunSlug)) {
    throw new Error('Resume report snapshot: manifest sourceRunSlug is invalid');
  }
  if (value.targetRunSlug !== targetRunSlug) {
    throw new Error(`Resume report snapshot: manifest targetRunSlug must match "${targetRunSlug}"`);
  }
  if (typeof value.createdAt !== 'string') {
    throw new Error('Resume report snapshot: manifest createdAt must be a canonical ISO timestamp');
  }
  assertManifestMetadata(value.sourceRunSlug, targetRunSlug, value.createdAt);
  if (!Array.isArray(value.files)) {
    throw new Error('Resume report snapshot: manifest files must be an array');
  }
  const seenPaths = new Set<string>();
  const files = value.files.map((entry, index): ResumeReportSnapshotFileEntry => {
    if (!isRecord(entry) || !hasOnlyKeys(entry, MANIFEST_FILE_KEYS)) {
      throw new Error(`Resume report snapshot: manifest files[${index}] has an invalid shape`);
    }
    if (typeof entry.path !== 'string' || !isValidManifestPath(entry.path)) {
      throw new Error(`Resume report snapshot: manifest files[${index}].path is invalid`);
    }
    if (
      seenPaths.has(entry.path)
    ) {
      throw new Error(`Resume report snapshot: manifest contains a reserved or duplicate path "${entry.path}"`);
    }
    if (typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error(`Resume report snapshot: manifest files[${index}].size is invalid`);
    }
    if (typeof entry.sha256 !== 'string' || !SHA256_PATTERN.test(entry.sha256)) {
      throw new Error(`Resume report snapshot: manifest files[${index}].sha256 is invalid`);
    }
    seenPaths.add(entry.path);
    return { path: entry.path, size: entry.size, sha256: entry.sha256 };
  });
  const resumeReportConsumers = value.version === 2
    ? value.resumeReportConsumers === undefined
      ? []
      : parseResumeReportConsumers(value.resumeReportConsumers, seenPaths)
    : undefined;
  const skippedEntries = value.skippedEntries === undefined
    ? undefined
    : parseSkippedEntries(value.skippedEntries, seenPaths);
  return {
    version: value.version,
    sourceRunSlug: value.sourceRunSlug,
    targetRunSlug,
    createdAt: value.createdAt,
    files,
    ...(skippedEntries === undefined ? {} : { skippedEntries }),
    ...(resumeReportConsumers === undefined ? {} : { resumeReportConsumers }),
  };
}

function parseSkippedEntries(
  value: unknown,
  filePaths: ReadonlySet<string>,
): readonly ResumeReportSnapshotSkippedEntry[] {
  if (!Array.isArray(value)) {
    throw new Error('Resume report snapshot: manifest skippedEntries must be an array');
  }
  const seenPaths = new Set<string>();
  return value.map((entry, index): ResumeReportSnapshotSkippedEntry => {
    if (!isRecord(entry) || !hasOnlyKeys(entry, MANIFEST_SKIPPED_ENTRY_KEYS)) {
      throw new Error(`Resume report snapshot: manifest skippedEntries[${index}] has an invalid shape`);
    }
    if (typeof entry.path !== 'string' || !isValidManifestPath(entry.path)
      || seenPaths.has(entry.path) || filePaths.has(entry.path)) {
      throw new Error(`Resume report snapshot: manifest skippedEntries[${index}].path is invalid`);
    }
    if (entry.reason !== 'symlink' && entry.reason !== 'non_regular') {
      throw new Error(`Resume report snapshot: manifest skippedEntries[${index}].reason is invalid`);
    }
    seenPaths.add(entry.path);
    return { path: entry.path, reason: entry.reason };
  });
}

function toPosixRelative(relativePath: string): string {
  return relativePath.split(sep).join('/');
}

function assertInside(baseAbs: string, candidateAbs: string, label: string): void {
  const prefix = baseAbs.endsWith(sep) ? baseAbs : baseAbs + sep;
  if (candidateAbs !== baseAbs && !candidateAbs.startsWith(prefix)) {
    throw new Error(`Resume report snapshot: ${label} escapes its run directory: ${candidateAbs}`);
  }
}

async function assertDirectoryChain(trustedRootAbs: string, targetDirAbs: string, label: string): Promise<void> {
  const trustedRoot = resolve(trustedRootAbs);
  const targetDir = resolve(targetDirAbs);
  assertInside(trustedRoot, targetDir, label);
  let current = trustedRoot;
  for (const component of relative(trustedRoot, targetDir).split(sep).filter(Boolean)) {
    current = join(current, component);
    const stat = await lstatOrUndefinedAsync(current);
    if (stat === undefined) {
      return;
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Resume report snapshot: ${label} contains a symlink: ${current}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Resume report snapshot: ${label} contains a non-directory path: ${current}`);
    }
  }
}

async function createDirectoryChain(trustedRootAbs: string, targetDirAbs: string, label: string): Promise<void> {
  const trustedRoot = resolve(trustedRootAbs);
  const targetDir = resolve(targetDirAbs);
  assertInside(trustedRoot, targetDir, label);
  let current = trustedRoot;
  for (const component of relative(trustedRoot, targetDir).split(sep).filter(Boolean)) {
    current = join(current, component);
    if (await lstatOrUndefinedAsync(current) === undefined) {
      await ensurePrivateDirectoryAsync(current);
    }
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) {
      throw new Error(`Resume report snapshot: ${label} contains a symlink: ${current}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`Resume report snapshot: ${label} contains a non-directory path: ${current}`);
    }
  }
}

interface CopyResult {
  readonly files: ResumeReportSnapshotFileEntry[];
  readonly skippedEntries: ResumeReportSnapshotSkippedEntry[];
}

const PRIVATE_FILE_MODE = 0o600;
type ResumeSnapshotEntryKind =
  | 'public'
  | 'execution'
  | 'excluded';

function classifyResumeSnapshotEntry(relativePath: string): ResumeSnapshotEntryKind {
  const internal = REPORT_EXECUTIONS_DIRECTORY;
  if (relativePath === REPORT_INTERNAL_NAMESPACE || relativePath === internal
    || relativePath === `${internal}/index.json`
    || relativePath === `${internal}/versions`
    || new RegExp(`^${internal.replaceAll('.', '\\.')}/versions/[a-f0-9-]+(?:/[^/]+)?$`).test(relativePath)) return 'execution';
  const classification = classifyReportRelativePath(relativePath);
  if (classification.kind === 'public') {
    return 'public';
  }
  return 'excluded';
}

async function inspectSnapshotSource<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof ResumeReportSnapshotSourceError) {
      throw error;
    }
    throw new ResumeReportSnapshotSourceError(
      `Resume report snapshot: source unavailable: ${getErrorMessage(error)}`,
      { cause: error },
    );
  }
}

/**
 * source reports/ を stagingDir へ再帰コピーしつつ manifest エントリを作る。
 * symlink・非通常ファイル（fifo 等）は追跡せず、除外一覧へ記録する。
 */
async function copyReportsTree(
  sourceRootSnapshot: PrivateDirectoryReadSnapshot,
  stagingRootAbs: string,
  relativeDir: string,
): Promise<CopyResult> {
  const files: ResumeReportSnapshotFileEntry[] = [];
  const skippedEntries: ResumeReportSnapshotSkippedEntry[] = [];
  const sourceRootAbs = sourceRootSnapshot.path;
  const sourceDirAbs = relativeDir === '' ? sourceRootAbs : join(sourceRootAbs, relativeDir);
  const directorySnapshot = relativeDir === ''
    ? sourceRootSnapshot
    : await inspectSnapshotSource(() => capturePrivateDirectoryReadSnapshotAsync(sourceDirAbs));
  await inspectSnapshotSource(() => assertPrivateDirectoryReadSnapshotAsync(directorySnapshot));
  const entryNames = await inspectSnapshotSource(() => readdir(sourceDirAbs));
  await inspectSnapshotSource(() => assertPrivateDirectoryReadSnapshotAsync(directorySnapshot));
  for (const entryName of entryNames) {
    const entryRel = relativeDir === '' ? entryName : join(relativeDir, entryName);
    const entryPosix = toPosixRelative(entryRel);
    const entryKind = classifyResumeSnapshotEntry(entryPosix);
    if (entryKind === 'excluded') {
      continue;
    }
    const entryAbs = resolve(sourceRootAbs, entryRel);
    assertInside(sourceRootAbs, entryAbs, `source entry "${entryPosix}"`);
    const stat = await inspectSnapshotSource(() => lstat(entryAbs));
    if (entryKind === 'execution' && (!stat.isDirectory() && (!stat.isFile()
      || !(entryPosix === `${REPORT_EXECUTIONS_DIRECTORY}/index.json`
        || entryPosix.startsWith(`${REPORT_EXECUTIONS_DIRECTORY}/versions/`) && entryPosix.split('/').length === 5)))) {
      continue;
    }
    if (stat.isSymbolicLink()) {
      skippedEntries.push({ path: entryPosix, reason: 'symlink' });
      continue;
    }
    if (stat.isDirectory()) {
      const copied = await copyReportsTree(sourceRootSnapshot, stagingRootAbs, entryRel);
      for (const file of copied.files) files.push(file);
      for (const skipped of copied.skippedEntries) skippedEntries.push(skipped);
      continue;
    }
    if (!stat.isFile()) {
      skippedEntries.push({ path: entryPosix, reason: 'non_regular' });
      continue;
    }
    const content = await inspectSnapshotSource(() => readRegularFileNoFollowAsync(entryAbs, stat));
    const stagingAbs = resolve(stagingRootAbs, entryRel);
    assertInside(stagingRootAbs, stagingAbs, `staged entry "${toPosixRelative(entryRel)}"`);
    const stagingDirectory = dirname(stagingAbs);
    await ensurePrivateDirectoryAsync(stagingDirectory);
    const inheritedMode = stat.mode & PRIVATE_FILE_MODE;
    await writePrivateFileWithModeAsync(stagingAbs, content, inheritedMode);
    if (entryKind === 'public') files.push({
      path: entryPosix,
      size: content.length,
      sha256: Buffer.from(await webcrypto.subtle.digest('SHA-256', content)).toString('hex'),
    });
  }
  return { files, skippedEntries };
}

function buildResumeRunPaths(cwd: string, runSlug: string, runsDirectory?: string) {
  return runsDirectory === undefined
    ? buildRunPaths(cwd, runSlug)
    : buildRunPathsFromRunsDirectory(runsDirectory, runSlug);
}

export function resumeArtifactsPath(cwd: string, runSlug: string, runsDirectory?: string): string {
  return join(buildResumeRunPaths(cwd, runSlug, runsDirectory).reportsRootAbs, RESUME_ARTIFACTS_FILE_NAME);
}

export function readResumeReportSnapshotManifest(
  cwd: string,
  runSlug: string,
  runsDirectory?: string,
): ResumeReportSnapshotManifest | undefined {
  if (!isValidReportDirName(runSlug)) {
    return undefined;
  }
  const manifestAbs = resumeArtifactsPath(cwd, runSlug, runsDirectory);
  const manifestStat = lstatOrUndefined(manifestAbs);
  if (manifestStat === undefined) {
    return undefined;
  }
  if (!manifestStat.isFile()) {
    throw new Error(`Resume report snapshot: manifest is not a regular file: ${manifestAbs}`);
  }
  const parsed: unknown = JSON.parse(readRegularFileNoFollow(manifestAbs, manifestStat).toString('utf-8'));
  return parseResumeReportSnapshotManifest(parsed, runSlug);
}

/**
 * source run の reports/ を target run の reports/ として継承する。
 *
 * 手順: 検証 → 一時ディレクトリへ再帰コピー + manifest を一時領域の**内側**に
 * 生成（reports/resume-artifacts.json、予約名）→ reports の rename **1回だけ**で
 * 公開。公開操作が単一 rename に集約されているため、ロールバックという概念が
 * 存在しない: rename 失敗（並行敗者の宛先既存を含む）時は staging を掃除する
 * だけで、公開済み状態に触る操作が一切ない。掃除自体が失敗しても公開物は
 * 不変のまま。
 */
export async function inheritResumeReportSnapshot(
  options: InheritResumeReportSnapshotOptions,
): Promise<ResumeReportSnapshotManifest> {
  const { cwd, sourceRunSlug, targetRunSlug } = options;
  if (!isValidReportDirName(targetRunSlug)) {
    throw new Error(`Resume report snapshot: invalid target run slug: ${targetRunSlug}`);
  }

  const targetPaths = buildResumeRunPaths(cwd, targetRunSlug, options.runsDirectory);
  activeSnapshotRuns.set(targetPaths.runRootAbs, (activeSnapshotRuns.get(targetPaths.runRootAbs) ?? 0) + 1);
  try {
    const runsRoot = options.runsDirectory === undefined
      ? resolve(cwd, '.takt', 'runs')
      : resolve(options.runsDirectory);
    const trustedRoot = options.runsDirectory === undefined ? cwd : runsRoot;
    await assertDirectoryChain(trustedRoot, targetPaths.runRootAbs, 'target run path');
    const targetReportsStat = await lstatOrUndefinedAsync(targetPaths.reportsAbs);
    if (targetReportsStat !== undefined && !targetReportsStat.isDirectory()) {
      throw new Error(`Resume report snapshot: target run "${targetRunSlug}" reports path is not a directory`);
    }
    if (targetReportsStat !== undefined && (await readdir(targetPaths.reportsAbs)).length !== 0) {
      throw new Error(
        `Resume report snapshot: target run "${targetRunSlug}" already has a non-empty reports directory; `
        + 'refusing to overwrite it with the inherited snapshot',
      );
    }
    if (!isValidReportDirName(sourceRunSlug)) {
      throw new ResumeReportSnapshotSourceError(`Resume report snapshot: invalid source run slug: ${sourceRunSlug}`);
    }
    if (sourceRunSlug === targetRunSlug) {
      throw new Error(`Resume report snapshot: source and target run slugs are identical: ${sourceRunSlug}`);
    }

    const sourcePaths = buildResumeRunPaths(cwd, sourceRunSlug, options.runsDirectory);
    const sourceRunStat = await inspectSnapshotSource(() => lstatOrUndefinedAsync(sourcePaths.runRootAbs));
    if (sourceRunStat === undefined) {
      throw new ResumeReportSnapshotSourceError(
        `Resume report snapshot: source run "${sourceRunSlug}" does not exist at ${sourcePaths.runRootAbs}`,
      );
    }
    if (!sourceRunStat.isDirectory()) {
      throw new ResumeReportSnapshotSourceError(
        `Resume report snapshot: source run "${sourceRunSlug}" is not a directory`,
      );
    }
    // source の reports/ パス自体が symlink の場合、外部ディレクトリを丸ごと
    // コピーしてしまう（boundary requirement）。中身の走査前にパス自体を lstat で拒否する。
    const sourceReportsStat = await inspectSnapshotSource(() => lstatOrUndefinedAsync(sourcePaths.reportsAbs));
    if (sourceReportsStat === undefined) {
      throw new ResumeReportSnapshotSourceError(
        `Resume report snapshot: source run "${sourceRunSlug}" reports directory does not exist at ${sourcePaths.reportsAbs}`,
      );
    }
    if (sourceReportsStat.isSymbolicLink()) {
      throw new ResumeReportSnapshotSourceError(
        `Resume report snapshot: source run "${sourceRunSlug}" reports path is a symlink; refusing to copy it`,
      );
    }
    if (!sourceReportsStat.isDirectory()) {
      throw new ResumeReportSnapshotSourceError(
        `Resume report snapshot: source run "${sourceRunSlug}" reports path is not a directory`,
      );
    }
    const sourceReportsSnapshot = await inspectSnapshotSource(() => capturePrivateDirectoryReadSnapshotAsync(sourcePaths.reportsAbs));

    await createDirectoryChain(trustedRoot, targetPaths.runRootAbs, 'target run path');
    await assertDirectoryChain(trustedRoot, targetPaths.runRootAbs, 'target run path');
    const stagingPrefix = join(targetPaths.runRootAbs, `${RESUME_REPORT_STAGING_PREFIX}${process.pid}-${randomUUID()}-`);
    let stagingRootAbs: string | undefined;
    // 公開は単一 rename に集約する（atomic publication requirement）。一時領域で reports コピーと
    // manifest（staged reports の内側の予約名）の両方を完成させてから rename する。
    // 失敗経路は staging の掃除のみで、公開済み状態に触る操作は存在しない —
    // 並行 resume の勝者破壊も、ロールバック失敗による中途半端な状態も
    // 原理的に起きない。
    let completed = false;
    try {
      stagingRootAbs = await mkdtemp(stagingPrefix);
      await ensurePrivateDirectoryAsync(stagingRootAbs);
      const { files, skippedEntries } = await copyReportsTree(sourceReportsSnapshot, stagingRootAbs, '');

      const createdAt = new Date().toISOString();
      assertManifestMetadata(sourceRunSlug, targetRunSlug, createdAt);
      const copiedFilePaths = new Set(files.map((file) => file.path));
      const manifest = parseResumeReportSnapshotManifest({
        version: 2,
        sourceRunSlug,
        targetRunSlug,
        createdAt,
        files: [...files].sort((a, b) => a.path.localeCompare(b.path)),
        skippedEntries: [...skippedEntries].sort((a, b) => a.path.localeCompare(b.path)),
        resumeReportConsumers: (options.resumeReportConsumers ?? []).map((consumer) => ({
          ...consumer,
          references: consumer.references.filter((reference) => copiedFilePaths.has(reference.path)),
        })),
      }, targetRunSlug);
      // manifest は staged reports の内側（予約名）— 空 source でも staged
      // reports は manifest 1ファイルを含むため、「空ディレクトリの公開」という
      // 窓自体が消える。
      const manifestPath = join(stagingRootAbs, RESUME_ARTIFACTS_FILE_NAME);
      await writePrivateFileWithModeAsync(manifestPath, JSON.stringify(manifest, null, 2), PRIVATE_FILE_MODE);

      const stagingStat = await lstat(stagingRootAbs);
      await publishPrivateDirectoryAsync(
        targetPaths.runRootAbs,
        stagingRootAbs,
        targetPaths.reportsAbs,
        stagingStat,
        targetReportsStat,
      );
      completed = true;
      return manifest;
    } finally {
      if (!completed && stagingRootAbs !== undefined) {
        const stagingStat = await lstatOrUndefinedAsync(stagingRootAbs);
        if (stagingStat !== undefined) {
          await removePrivateDirectoryAsync(targetPaths.runRootAbs, stagingRootAbs, stagingStat);
        }
      }
    }
  } finally {
    const remaining = activeSnapshotRuns.get(targetPaths.runRootAbs)! - 1;
    if (remaining === 0) activeSnapshotRuns.delete(targetPaths.runRootAbs);
    else activeSnapshotRuns.set(targetPaths.runRootAbs, remaining);
  }
}

// A force-failed task may still be copying in this worker; its record is not a resource lifetime.
const activeSnapshotRuns = new Map<string, number>();

export async function cleanupResumeReportSnapshots(options: {
  cwd: string;
  runsDirectory?: string;
  runSlugs: readonly string[];
}): Promise<string[]> {
  const cleaned: string[] = [];
  for (const runSlug of new Set(options.runSlugs)) {
    if (!isValidReportDirName(runSlug)) throw new Error(`Resume report cleanup: invalid run slug: ${runSlug}`);
    const paths = buildResumeRunPaths(options.cwd, runSlug, options.runsDirectory);
    const trustedRoot = options.runsDirectory === undefined ? options.cwd : resolve(options.runsDirectory);
    await assertDirectoryChain(trustedRoot, paths.runRootAbs, 'cleanup run path');
    const stat = await lstatOrUndefinedAsync(paths.runRootAbs);
    if (stat === undefined) {
      if (!activeSnapshotRuns.has(paths.runRootAbs)) cleaned.push(runSlug);
      continue;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Resume report cleanup: run path is not a directory');
    if (await cleanupAbandonedStaging({ path: paths.runRootAbs, stat })) cleaned.push(runSlug);
  }
  return cleaned;
}

async function cleanupAbandonedStaging(root: PrivateDirectoryReadSnapshot): Promise<boolean> {
  await assertPrivateDirectoryReadSnapshotAsync(root);
  const names = await readdir(root.path);
  await assertPrivateDirectoryReadSnapshotAsync(root);
  for (const name of names) {
    if (activeSnapshotRuns.has(root.path)) return false;
    if (!name.startsWith(RESUME_REPORT_STAGING_PREFIX)) continue;
    const path = join(root.path, name);
    const stat = await lstatOrUndefinedAsync(path);
    if (stat === undefined) continue;
    await assertPrivateDirectoryReadSnapshotAsync(root);
    if (activeSnapshotRuns.has(root.path)) return false;
    if (stat.isSymbolicLink()) {
      try { await unlink(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    else if (stat.isDirectory()) await removePrivateDirectoryAsync(root.path, path, stat);
  }
  return !activeSnapshotRuns.has(root.path);
}

function lstatOrUndefined(pathAbs: string): Stats | undefined {
  try {
    return lstatSync(pathAbs) as Stats;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}
