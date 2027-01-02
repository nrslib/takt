import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, unlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod/v4';
import { createLogger } from '../../shared/utils/index.js';
import { FileAsyncLock } from '../daemon/lock.js';
import { hasCode, readPrivateFile, syncPrivateDirectory, writePrivateFile } from '../daemon/privateFile.js';
import { isGoalCommitIncluded, runGoalGit } from '../goals/git-command.js';
import { buildSummaryGitEnvironment } from './git.js';

const KEY = /^(?:pr|run|goal)-[0-9a-f]{64}$/u;
const SUMMARY_LIMIT = 32 * 1024 * 1024;
const metadataSchema = z.object({ title: z.string(), head: z.string().optional(), published: z.literal(true).optional(),
  task: z.string().optional(), runDirectory: z.string().optional(), reportDirectory: z.string().optional(),
  bodyPublicationPending: z.literal(true).optional() });
type SummaryMetadata = z.infer<typeof metadataSchema>;
const generationSchema = z.uuid();
const storedMetadataSchema = metadataSchema.extend({ htmlGeneration: generationSchema.optional() });
type StoredSummaryMetadata = z.infer<typeof storedMetadataSchema>;
const log = createLogger('pr-summary');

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
  const root = await directory(cwd);
  if (key.startsWith('pr-')) return readPublishedPage(root, key, (path) => readPrivateFile(path, SUMMARY_LIMIT));
  return readPrivateFile(summaryPath(root, key, 'html'), SUMMARY_LIMIT);
}

async function storedSummaryFile(path: string) {
  return lstat(path).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return undefined;
    throw error;
  });
}

export async function hasPublishedSummaryPage(cwd: string, key: string): Promise<boolean> {
  return (await readPublishedPage(await directory(cwd), key, () => true)) === true;
}

export async function readSummaryMetadata(cwd: string, key: string): Promise<SummaryMetadata | undefined> {
  const root = await directory(cwd);
  if (key.startsWith('pr-')) return readPublishedPage(root, key, (_path, metadata) => metadataSchema.parse(metadata));
  const stored = await readStoredMetadata(root, key);
  return stored === undefined ? undefined : metadataSchema.parse(stored);
}

export async function hasGoalSummaryForHead(cwd: string, goalId: string, head: string): Promise<boolean> {
  const content = await readStoredMetadataContent(await directory(cwd), summaryKey('goal', goalId));
  if (content === undefined) return false;
  try {
    return storedMetadataSchema.safeParse(JSON.parse(content.toString('utf8'))).data?.head === head;
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

function readStoredMetadataContent(root: string, key: string): Promise<Buffer | undefined> {
  return readPrivateFile(summaryPath(root, key, 'json'), 64 * 1024);
}

async function readStoredMetadata(root: string, key: string): Promise<StoredSummaryMetadata | undefined> {
  const content = await readStoredMetadataContent(root, key);
  if (content === undefined) return undefined;
  const metadata = storedMetadataSchema.parse(JSON.parse(content.toString('utf8')));
  if (metadata.head === undefined && (!key.startsWith('run-') || metadata.published === true)) {
    throw new Error('Published or goal summary commit is unavailable');
  }
  return metadata;
}

function publishedHtmlName(key: string, generation: string): string {
  return `${key}.${generation}.html`;
}

async function readPublishedPage<T>(root: string, key: string,
  read: (path: string, metadata: StoredSummaryMetadata) => T | undefined | Promise<T | undefined>,
): Promise<T | undefined> {
  let metadata = await readStoredMetadata(root, key);
  while (metadata?.published === true && metadata.htmlGeneration !== undefined) {
    const path = join(root, publishedHtmlName(key, metadata.htmlGeneration));
    if ((await storedSummaryFile(path))?.isFile()) {
      const result = await read(path, metadata);
      if (result !== undefined) return result;
    }
    // A reader can lose the previous HTML to cleanup after reading its reference.
    const latest = await readStoredMetadata(root, key);
    if (latest?.htmlGeneration === metadata.htmlGeneration) return undefined;
    metadata = latest;
  }
  return undefined;
}

export const MAX_SUMMARY_PAGE_SIZE = 50;

export async function listSummaryPages(cwd: string, { after, limit = MAX_SUMMARY_PAGE_SIZE }: {
  readonly after?: string;
  readonly limit?: number;
} = {}): Promise<{ pages: { key: string; title: string }[]; next: string | null }> {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_SUMMARY_PAGE_SIZE
    || (after !== undefined && !KEY.test(after))) throw new Error('Invalid summary page range');
  const root = await directory(cwd);
  const files = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT')) return [];
    throw error;
  });
  const keys = files.flatMap((file) => {
    const key = file.name.slice(0, -5);
    return file.isFile() && file.name.endsWith('.json') && KEY.test(key) && (after === undefined || key > after) ? [key] : [];
  }).sort();
  const window = keys.slice(0, limit);
  const pages: { key: string; title: string }[] = [];
  for (const key of window) {
    if (key.startsWith('pr-')) {
      const title = await readPublishedPage(root, key, (_path, metadata) => metadata.title);
      if (title !== undefined) pages.push({ key, title });
    } else if ((await storedSummaryFile(summaryPath(root, key, 'html')))?.isFile()) {
      const metadata = await readStoredMetadata(root, key);
      if (metadata !== undefined) pages.push({ key, title: metadata.title });
    }
  }
  return { pages, next: keys.length > limit ? window.at(-1)! : null };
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

export async function readPublishedSummaryMetadata(cwd: string, key: string, signal: AbortSignal): Promise<SummaryMetadata | undefined> {
  const name = `${key}.json`;
  const root = await directory(cwd);
  const stat = await storedSummaryFile(summaryPath(root, key, 'json'));
  if (!stat?.isFile() || stat.nlink !== 1) return undefined;
  await assertIgnoredSummaryFile(cwd, name, signal);
  return readPublishedPage(root, key, async (path, metadata) => {
    await assertIgnoredSummaryFile(cwd, basename(path), signal);
    return (await storedSummaryFile(path))?.isFile() ? metadataSchema.parse(metadata) : undefined;
  });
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

async function removeUnreferencedPrPages(cwd: string, root: string, key: string, metadataSynced: boolean): Promise<void> {
  if (await directory(cwd) !== root) throw new Error('Summary directory changed');
  const committed = await readStoredMetadata(root, key);
  // A failed directory sync can follow a successful metadata replacement.
  if (!metadataSynced) await syncPrivateDirectory(root);
  const current = committed?.htmlGeneration;
  const prefix = `${key}.`;
  for (const file of await readdir(root, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.startsWith(prefix) || !file.name.endsWith('.html')) continue;
    const generation = file.name.slice(prefix.length, -5);
    if (generation !== current && generationSchema.safeParse(generation).success) {
      await unlink(join(root, file.name)).catch((error: unknown) => { if (!hasCode(error, 'ENOENT')) throw error; });
    }
  }
}

export async function withGoalSummaryGeneration(
  cwd: string, goalId: string, head: string, signal: AbortSignal, generate: () => Promise<void>,
): Promise<void> {
  const preparation = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
  const root = await ensureSummaryDirectory(cwd, preparation);
  const key = summaryKey('goal', JSON.stringify([goalId, head]));
  const name = `${key}.generation.lock`;
  await assertIgnoredSummaryFile(cwd, name, preparation);
  // Let a bounded capture finish without holding the goal or page publication lock.
  const purpose = 'goal-summary-generation';
  await new FileAsyncLock().exclusiveWithAcquisitionTimeout(join(root, name), generate, {
    signal, timeoutMs: 5_000, ownerPurpose: purpose, pauseAcquisitionTimeoutFor: purpose,
  });
}

export async function withSummaryPublication(
  cwd: string, key: string, signal: AbortSignal,
  publish: (
    write: (html: string, metadata: SummaryMetadata) => Promise<void>,
    writeMetadata: (metadata: SummaryMetadata) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  const root = await ensureSummaryDirectory(cwd, signal);
  const htmlPath = summaryPath(root, key, 'html');
  const metadataPath = summaryPath(root, key, 'json');
  const pr = key.startsWith('pr-');
  await new FileAsyncLock().exclusiveWithAcquisitionTimeout(join(root, `${key}.lock`), async () => {
    if (!pr) await assertIgnoredSummaryFile(cwd, `${key}.html`, signal);
    await assertIgnoredSummaryFile(cwd, `${key}.json`, signal);
    const saveMetadata = async (metadata: StoredSummaryMetadata) => {
      if (await directory(cwd) !== root) throw new Error('Summary directory changed');
      await writePrivateFile(metadataPath, JSON.stringify(metadata), signal);
    };
    await publish(async (html, metadata) => {
      if (Buffer.byteLength(html) > SUMMARY_LIMIT || await directory(cwd) !== root) throw new Error('Invalid summary publication');
      if (!pr) {
        await writePrivateFile(htmlPath, html, signal);
        await saveMetadata(metadata);
        return;
      }
      const htmlGeneration = randomUUID();
      const filename = publishedHtmlName(key, htmlGeneration);
      await assertIgnoredSummaryFile(cwd, filename, signal);
      if (await directory(cwd) !== root) throw new Error('Summary directory changed');
      let metadataSynced = false;
      try {
        await writePrivateFile(join(root, filename), html, signal);
        await saveMetadata({ ...metadata, htmlGeneration });
        metadataSynced = true;
      } finally {
        await removeUnreferencedPrPages(cwd, root, key, metadataSynced).catch((error: unknown) => {
          log.warn('Unreferenced PR summary cleanup failed', { kind: error instanceof Error ? error.name : 'UnknownError' });
        });
      }
    }, async (metadata) => {
      if (!pr) {
        await saveMetadata(metadata);
        return;
      }
      const current = await readStoredMetadata(root, key);
      if (current?.published !== true || current.htmlGeneration === undefined) {
        throw new Error('Published PR summary generation is unavailable');
      }
      await saveMetadata({ ...metadata, htmlGeneration: current.htmlGeneration });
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
