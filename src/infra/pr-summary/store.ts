import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod/v4';
import { FileAsyncLock } from '../daemon/lock.js';
import { hasCode, readPrivateFile, writePrivateFile } from '../daemon/privateFile.js';
import { isGoalCommitIncluded, runGoalGit } from '../goals/git-command.js';
import { buildSummaryGitEnvironment } from './git.js';

const KEY = /^(?:pr|run|goal)-[0-9a-f]{64}$/u;
const SUMMARY_LIMIT = 32 * 1024 * 1024;
const metadataSchema = z.object({ title: z.string(), head: z.string().optional(), published: z.literal(true).optional(),
  task: z.string().optional(), runDirectory: z.string().optional(), reportDirectory: z.string().optional() });
type SummaryMetadata = z.infer<typeof metadataSchema>;

export function summaryKey(kind: 'pr' | 'run' | 'goal', value: string): string {
  return `${kind}-${createHash('sha256').update(value).digest('hex')}`;
}

async function directory(cwd: string): Promise<string> {
  const root = await realpath(cwd);
  const takt = join(root, '.takt');
  const summaries = join(takt, 'summaries');
  for (const path of [takt, summaries]) {
    const stat = await lstat(path).catch((error: unknown) => {
      if (hasCode(error, 'ENOENT')) return undefined;
      throw error;
    });
    if (stat !== undefined && (!stat.isDirectory() || await realpath(path) !== path)) {
      throw new Error('Unsafe summary directory');
    }
  }
  return summaries;
}

function summaryPath(root: string, key: string, extension: 'html' | 'json'): string {
  if (!KEY.test(key)) throw new Error('Invalid summary identifier');
  return join(root, `${key}.${extension}`);
}

export async function readSummaryPage(cwd: string, key: string): Promise<Buffer | undefined> {
  if (key.startsWith('pr-') && (await readSummaryMetadata(cwd, key))?.published !== true) return undefined;
  return readPrivateFile(summaryPath(await directory(cwd), key, 'html'), SUMMARY_LIMIT);
}

async function storedSummaryFile(path: string) {
  return lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
}

export async function hasPublishedSummaryPage(cwd: string, key: string): Promise<boolean> {
  const metadata = await readSummaryMetadata(cwd, key);
  if (metadata?.published !== true) return false;
  const html = await storedSummaryFile(summaryPath(await directory(cwd), key, 'html'));
  return html?.isFile() === true;
}

export async function readSummaryMetadata(cwd: string, key: string): Promise<SummaryMetadata | undefined> {
  const content = await readPrivateFile(summaryPath(await directory(cwd), key, 'json'), 64 * 1024);
  if (content === undefined) return undefined;
  const metadata = metadataSchema.parse(JSON.parse(content.toString('utf8')));
  if (metadata.head === undefined && (!key.startsWith('run-') || metadata.published === true)) {
    throw new Error('Published or goal summary commit is unavailable');
  }
  return metadata;
}

export async function listSummaryPages(cwd: string): Promise<readonly { key: string; title: string }[]> {
  const root = await directory(cwd);
  const files = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  });
  const pages: { key: string; title: string }[] = [];
  for (const file of files) {
    if (!file.isFile() || !file.name.endsWith('.html')) continue;
    const key = file.name.slice(0, -5);
    if (!KEY.test(key)) continue;
    const metadata = await readSummaryMetadata(cwd, key);
    if (metadata !== undefined && (!key.startsWith('pr-') || metadata.published === true)) {
      pages.push({ key, title: metadata.title });
    }
  }
  return pages;
}

async function ensureSummaryDirectory(cwd: string, signal: AbortSignal): Promise<string> {
  const root = await directory(cwd);
  const env = await buildSummaryGitEnvironment(cwd, signal);
  const tracked = await runGoalGit(cwd, ['ls-files', '-z', '--', '.takt/summaries'], 4096, signal, [0], env);
  if (tracked.truncated || tracked.output.length > 0) throw new Error('Summary directory contains tracked files');
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (await directory(cwd) !== root) throw new Error('Summary directory changed');
  await writePrivateFile(join(root, '.gitignore'), '*\n', signal);
  return root;
}

async function assertIgnoredSummaryFile(cwd: string, name: string, signal: AbortSignal): Promise<void> {
  const env = await buildSummaryGitEnvironment(cwd, signal);
  // check-ignore handles path names without Git pathspec magic.
  delete env.GIT_LITERAL_PATHSPECS;
  const ignored = await runGoalGit(cwd, ['check-ignore', '--quiet', '--', `.takt/summaries/${name}`], 4096, signal, [0, 1], env);
  if (ignored.code !== 0) throw new Error('Summary file is not ignored by Git');
}

const reportSnapshot = z.array(z.object({ filename: z.string(), content: z.string() }));
const REPORT_SNAPSHOT_LIMIT = 8 * 1024 * 1024;

export async function readSummaryReportSnapshot(cwd: string, goalId: string, runSlug: string) {
  const key = summaryKey('run', JSON.stringify([goalId, runSlug]));
  const file = await readPrivateFile(join(await directory(cwd), `${key}.evidence.json`), REPORT_SNAPSHOT_LIMIT);
  return file === undefined ? undefined : reportSnapshot.parse(JSON.parse(file.toString('utf8')));
}

export async function readPublishedSummaryMetadata(cwd: string, key: string, signal: AbortSignal) {
  const name = `${key}.json`;
  const root = await directory(cwd);
  const stat = await storedSummaryFile(summaryPath(root, key, 'json'));
  if (!stat?.isFile() || stat.nlink !== 1) return undefined;
  await assertIgnoredSummaryFile(cwd, name, signal);
  const metadata = await readSummaryMetadata(cwd, key);
  const html = await storedSummaryFile(summaryPath(root, key, 'html'));
  return metadata?.published === true && html?.isFile() ? metadata : undefined;
}

export async function writeSummaryReportSnapshot(
  cwd: string, goalId: string, runSlug: string, reports: readonly { filename: string; content: string }[], signal: AbortSignal,
): Promise<void> {
  const filename = `${summaryKey('run', JSON.stringify([goalId, runSlug]))}.evidence.json`;
  const body = JSON.stringify(reports);
  if (Buffer.byteLength(body) > REPORT_SNAPSHOT_LIMIT) throw new Error('Summary report snapshot exceeds its limit');
  const root = await ensureSummaryDirectory(cwd, signal);
  await assertIgnoredSummaryFile(cwd, filename, signal);
  if (await directory(cwd) !== root) throw new Error('Summary directory changed');
  await writePrivateFile(join(root, filename), body, signal, { directoryExists: true });
}

export async function withSummaryPublication(
  cwd: string, key: string, signal: AbortSignal,
  publish: (write: (html: string, metadata: SummaryMetadata) => Promise<void>) => Promise<void>,
): Promise<void> {
  const root = await ensureSummaryDirectory(cwd, signal);
  const htmlPath = summaryPath(root, key, 'html');
  const metadataPath = summaryPath(root, key, 'json');
  await new FileAsyncLock().exclusiveWithAcquisitionTimeout(join(root, `${key}.lock`), async () => {
    await assertIgnoredSummaryFile(cwd, `${key}.html`, signal);
    await assertIgnoredSummaryFile(cwd, `${key}.json`, signal);
    await publish(async (html, metadata) => {
      if (Buffer.byteLength(html) > SUMMARY_LIMIT || await directory(cwd) !== root) throw new Error('Invalid summary publication');
      await writePrivateFile(htmlPath, html, signal);
      await writePrivateFile(metadataPath, JSON.stringify(metadata), signal);
    });
  }, { signal, timeoutMs: 5000 });
}

export async function removePendingGoalSummary(
  cwd: string, goalId: string, executionDirectory: string, publishedHead: string, signal: AbortSignal,
): Promise<void> {
  const root = await directory(cwd);
  const key = summaryKey('goal', goalId);
  await new FileAsyncLock().exclusiveWithAcquisitionTimeout(join(root, `${key}.lock`), async () => {
    const pending = await readSummaryMetadata(cwd, key);
    if (pending?.head === undefined) return;
    const env = await buildSummaryGitEnvironment(executionDirectory, signal);
    if (!await isGoalCommitIncluded(executionDirectory, pending.head, publishedHead, signal, env)) return;
    for (const extension of ['html', 'json'] as const) {
      await unlink(summaryPath(root, key, extension)).catch((error: unknown) => {
        if (!hasCode(error, 'ENOENT')) throw error;
      });
    }
  }, { signal, timeoutMs: 5000 });
}
