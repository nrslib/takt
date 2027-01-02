import { lstat, mkdir } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod/v4';
import { ConversationIdSchema } from './schema.js';
import { FileAsyncLock, type DaemonSaveAttempt, type MeasureSaveWrite } from '../daemon/lock.js';
import { reportDaemonError, type DiagnosticWriter } from '../daemon/diagnostics.js';
import { readEntirePrivateFile, ensurePrivateDirectory, preparePrivateFileWrite, writePrivateFile } from '../daemon/privateFile.js';
import { ImageAttachmentPlaceholderSchema } from '../../shared/types/image-attachments.js';

const image = z.object({ id: z.uuid(), owner: z.uuid(), placeholder: ImageAttachmentPlaceholderSchema,
  fileName: z.string().regex(/^image-[1-9]\d*\.(png|jpg|gif|webp)$/) }).strict();
const absolutePath = z.string().refine(isAbsolute);
const workflow = z.object({ id: z.uuid(), repositoryDirectory: absolutePath, taskDirectory: absolutePath,
  imageIds: z.array(z.uuid()), copies: z.array(z.object({ root: absolutePath, taskDirectory: absolutePath }).strict()) }).strict();
const metadata = z.object({ images: z.array(image), lastIndex: z.number().int().nonnegative(),
  deleting: z.array(image).optional(), workflows: z.array(workflow).optional(),
}).strict().superRefine((value, ctx) => {
  for (const field of ['id', 'placeholder', 'fileName'] as const) {
    if (new Set(value.images.map((item) => item[field])).size !== value.images.length) ctx.addIssue({ code: 'custom', message: `Duplicate image ${field}` });
  }
});
export type ConversationImageMetadata = z.infer<typeof metadata>;

/** Each parent is private and is checked before the next child is created. */
export async function ensureImageDirectory(root: string, components: readonly string[]): Promise<string> {
  let directory = resolve(root);
  for (const component of components) {
    if (component === '' || component === '.' || component === '..' || /[/\\]/u.test(component)) throw new Error('Invalid image directory component');
    directory = join(directory, component);
    try { await mkdir(directory, { mode: 0o700 }); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe image directory');
    await ensurePrivateDirectory(directory);
  }
  return directory;
}

export class ConversationImageStore {
  readonly root: string;
  readonly directory: string;
  private readonly metadataPath: string;
  private readonly lock = new FileAsyncLock();
  constructor(readonly cwd: string, readonly conversationId: string) {
    ConversationIdSchema.parse(conversationId);
    this.root = join(cwd, '.takt', 'manager-images');
    this.directory = join(this.root, conversationId);
    this.metadataPath = join(this.directory, 'images.json');
  }
  async exclusiveWithAcquisitionTimeout<T>(action: (measureWrite: MeasureSaveWrite) => Promise<T>,
    signal: AbortSignal = new AbortController().signal, diagnosticWriter?: DiagnosticWriter): Promise<T> {
    await ensureImageDirectory(this.cwd, ['.takt', 'manager-images', this.conversationId]);
    return this.lock.save([join(this.directory, '.lock')],
      { signal, operation: 'image-attachments', acquisitionOnly: true,
        ...(diagnosticWriter === undefined ? {} : { diagnosticWriter }) }, ({ measureWrite }) => action(measureWrite));
  }
  async exclusiveForSave<T>(action: (attempt: DaemonSaveAttempt) => Promise<T>,
    options?: { diagnosticWriter?: DiagnosticWriter; recoverCommittedReleaseIo?: true }): Promise<T> {
    await ensureImageDirectory(this.cwd, ['.takt', 'manager-images', this.conversationId]);
    return this.lock.save([join(this.directory, '.lock')],
      { signal: new AbortController().signal, operation: 'image-attachments', ...options }, action);
  }
  async read(): Promise<ConversationImageMetadata> {
    let directory = resolve(this.cwd);
    for (const component of ['.takt', 'manager-images', this.conversationId]) {
      directory = join(directory, component);
      let stat;
      try { stat = await lstat(directory); }
      catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { images: [], lastIndex: 0 };
        throw error;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe image directory');
    }
    const content = await readEntirePrivateFile(this.metadataPath);
    return content === undefined ? { images: [], lastIndex: 0 } : metadata.parse(JSON.parse(content.toString('utf8')));
  }
  async save(value: ConversationImageMetadata, write: (action: (signal?: AbortSignal) => Promise<void>) => Promise<void>): Promise<void> {
    const content = JSON.stringify(metadata.parse(value));
    await write((signal) => writePrivateFile(this.metadataPath, content, signal,
      { reportCommittedCleanupFailure: reportDaemonError }));
  }
  async savePending(value: ConversationImageMetadata, attempt: DaemonSaveAttempt, phase: 'reservation' | 'final'): Promise<void> {
    const content = JSON.stringify(metadata.parse(value));
    const publish = preparePrivateFileWrite(this.metadataPath, content, reportDaemonError);
    await attempt.writePending(async (signal) => {
      await publish(signal);
      if (phase === 'reservation') signal.throwIfAborted();
    });
    if (phase === 'final') attempt.markCommitted();
  }
  path(fileName: string): string {
    image.shape.fileName.parse(fileName);
    return join(this.directory, 'attachments', fileName);
  }
}
