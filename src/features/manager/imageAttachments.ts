import { randomUUID } from 'node:crypto';
import { lstat, unlink } from 'node:fs/promises';
import { basename, join, relative, resolve, sep } from 'node:path';
import type { ManagerImageAttachmentReference } from '../../shared/types/image-attachments.js';
import { ConversationImageStore, ensureImageDirectory, type ConversationImageMetadata } from '../../infra/conversations/imageAttachments.js';
import { preparePrivateFileWrite, readPrivateFile, writeNewPrivateFile, writePrivateFile } from '../../infra/daemon/privateFile.js';
import { reportDaemonError } from '../../infra/daemon/diagnostics.js';
import type { DaemonSaveAttempt, MeasureSaveWrite } from '../../infra/daemon/lock.js';
import { createImageAttachmentCollection } from '../../shared/utils/imageAttachmentStore.js';
import { MAX_INLINE_IMAGE_BYTES, validatePastedImage } from '../interactive/inlineImagePaste.js';
import { selectReferencedImageAttachments } from '../../shared/utils/imageAttachmentSelection.js';
import { ConversationError } from './conversationErrors.js';
import type { ConversationAssignment } from '../../infra/conversations/schema.js';
import { hasTaskDirectory } from '../../infra/task/taskStateReader.js';
import { removePrivateImageCopy } from '../../infra/conversations/imageFiles.js';
import type { Admission } from '../../core/daemon/events.js';

export async function managerImageDirectory(assignment: ConversationAssignment, configDirectory: string): Promise<string> {
  if (assignment.kind === 'daemon') return ensureImageDirectory(configDirectory, ['director']);
  if (assignment.kind === 'repository') return assignment.repositoryDirectory;
  return ensureImageDirectory(configDirectory, ['workspaces', assignment.workspaceId]);
}

export interface ManagerImageReferences {
  hasImageReference(conversationId: string, imageId: string, activeOnly?: boolean): Promise<boolean>;
}

async function readImage(cwd: string, root: string, path: string): Promise<Buffer> {
  const suffix = relative(root, resolve(path));
  if (suffix === '' || suffix.startsWith('..' + sep) || suffix === '..' || resolve(root, suffix) !== resolve(path)) throw new ConversationError('invalid_input');
  let directory = resolve(cwd);
  // The image root and all descendants must not redirect reads outside the managed area.
  for (const component of [...relative(resolve(cwd), root).split(sep), ...suffix.split(sep).slice(0, -1)]) {
    directory = join(directory, component);
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new ConversationError('invalid_input');
  }
  const data = await readPrivateFile(path, MAX_INLINE_IMAGE_BYTES);
  if (data === undefined) throw new ConversationError('unavailable_attachment');
  validatePastedImage(data, basename(path));
  return data;
}

export async function readManagerImage(cwd: string, path: string): Promise<Buffer> {
  return readImage(cwd, join(resolve(cwd), '.takt', 'manager-images'), path);
}

export async function readTemporaryManagerImage(cwd: string, path: string): Promise<Buffer> {
  return readImage(cwd, join(resolve(cwd), '.takt', 'tmp', 'images'), path);
}

export async function resolveManagerImages(cwd: string, conversationId: string, ids: readonly string[]): Promise<ManagerImageAttachmentReference[]> {
  if (ids.length === 0) return [];
  const store = new ConversationImageStore(cwd, conversationId);
  const metadata = await store.read();
  const references: ManagerImageAttachmentReference[] = [];
  for (const id of ids) {
    const image = metadata.images.find((image) => image.id === id);
    if (image === undefined) throw new ConversationError('unavailable_attachment');
    const path = store.path(image.fileName);
    await readManagerImage(cwd, path);
    references.push({ id, placeholder: image.placeholder, path });
  }
  return references;
}

export class ManagerImageAttachments {
  constructor(private readonly references: ManagerImageReferences) {}

  async cleanup(cwd: string, conversationId: string, connectedOwners: () => readonly string[],
    recordProgress?: () => Promise<void>): Promise<void> {
    const metadata = await new ConversationImageStore(cwd, conversationId).read();
    const owners = new Set([...metadata.images, ...metadata.deleting ?? []].map((image) => image.owner));
    for (const owner of owners) {
      await this.release(cwd, conversationId, owner, () => connectedOwners().includes(owner));
      await recordProgress?.();
    }
  }

  async prepare(cwd: string, conversationId: string, owner: string, sourcePath: string,
    input?: { configDirectory: string; directory: string }): Promise<ManagerImageAttachmentReference> {
    const store = new ConversationImageStore(cwd, conversationId);
    return store.exclusiveForSave(async (attempt) => {
      const data = input === undefined ? await readTemporaryManagerImage(cwd, sourcePath)
        : await readImage(input.configDirectory, input.directory, sourcePath);
      const image = validatePastedImage(data, basename(sourcePath));
      return this.storeImage(store, owner, image.data, image.mimeType, attempt.measureWrite, attempt);
    }, { recoverCommittedReleaseIo: true });
  }

  private async storeImage(store: ConversationImageStore, owner: string, data: Buffer, mimeType: string,
    measureWrite: MeasureSaveWrite, attempt?: DaemonSaveAttempt): Promise<ManagerImageAttachmentReference> {
    const metadata = await store.read();
    const id = randomUUID();
    if (metadata.images.some((image) => image.id === id)) throw new ConversationError('invalid_input');
    attempt?.signal.throwIfAborted();
    await ensureImageDirectory(store.cwd, ['.takt', 'manager-images', store.conversationId, 'attachments']);
    const ignore = join(store.directory, '.gitignore');
    if (attempt === undefined) {
      await measureWrite(() => writePrivateFile(ignore, '*\n', undefined, { reportCommittedCleanupFailure: reportDaemonError }));
    } else {
      await attempt.writePending(preparePrivateFileWrite(ignore, '*\n', reportDaemonError));
    }
    const saveMetadata = (value: ConversationImageMetadata, phase: 'reservation' | 'final') => attempt === undefined
      ? store.save(value, measureWrite) : store.savePending(value, attempt, phase);
    const attachments = createImageAttachmentCollection({ tmpRoot: store.root, sessionId: store.conversationId,
      initialAttachments: metadata.images.map((image) => ({ ...image, tempPath: store.path(image.fileName) })),
      initialAttachmentIndex: metadata.lastIndex }, async (attachment, data) => {
      const index = Number(attachment.placeholder.match(/\d+/u)![0]);
      await saveMetadata({ ...metadata, lastIndex: index }, 'reservation');
      if (attempt === undefined) await measureWrite(() => writeNewPrivateFile(attachment.tempPath, data));
      else await attempt.writePending((signal) => writeNewPrivateFile(attachment.tempPath, data, signal));
    });
    const saved = await attachments.saveImage(data, mimeType);
    try {
      await saveMetadata({ ...metadata, images: [...metadata.images, { id, owner, placeholder: saved.placeholder, fileName: saved.fileName }],
        lastIndex: Number(saved.placeholder.match(/\d+/u)![0]) }, 'final');
    } catch (error) {
      try {
        // Directory sync can fail after the metadata has started referencing this file.
        if (attempt === undefined || !(await store.read()).images.some((image) => image.id === id)) await unlink(saved.tempPath);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], 'Image metadata write and cleanup failed');
      }
      throw error;
    }
    return { id, placeholder: saved.placeholder, path: saved.tempPath };
  }

  async acceptTransfer(source: { cwd: string; conversationId: string }, target: { cwd: string; conversationId: string },
    text: string, ids: readonly string[], signal: AbortSignal,
    accept: (text: string, imageAttachmentIds: string[]) => Promise<Admission>): Promise<Admission> {
    const sourceStore = new ConversationImageStore(source.cwd, source.conversationId);
    const targetStore = new ConversationImageStore(target.cwd, target.conversationId);
    return sourceStore.exclusiveWithAcquisitionTimeout(async () => {
      signal.throwIfAborted();
      const metadata = await sourceStore.read();
      const selected: typeof metadata.images = [];
      for (const id of new Set(ids)) {
        const image = metadata.images.find((image) => image.id === id);
        if (image === undefined || !await this.references.hasImageReference(source.conversationId, id)) {
          throw new ConversationError('unavailable_attachment');
        }
        selected.push(image);
      }
      return targetStore.exclusiveWithAcquisitionTimeout(async (measureWrite) => {
        const owner = randomUUID();
        const copies: ManagerImageAttachmentReference[] = [];
        const placeholders = new Map<string, string>();
        try {
          for (const image of selected) {
            signal.throwIfAborted();
            const bytes = await readManagerImage(source.cwd, sourceStore.path(image.fileName));
            const validated = validatePastedImage(bytes, image.fileName);
            const copy = await this.storeImage(targetStore, owner, validated.data, validated.mimeType, measureWrite);
            copies.push(copy);
            placeholders.set(image.placeholder, copy.placeholder);
          }
          signal.throwIfAborted();
          const placeholderPattern = /\[Image #[1-9]\d*\]/gu;
          const unselectedPlaceholders = new Set(Array.from(text.matchAll(placeholderPattern), ([placeholder]) => placeholder)
            .filter((placeholder) => !placeholders.has(placeholder)));
          if (copies.some((image) => unselectedPlaceholders.has(image.placeholder))) throw new ConversationError('invalid_input');
          const transferredText = text.replace(placeholderPattern, (placeholder) => placeholders.get(placeholder) ?? placeholder);
          return await accept(transferredText, copies.map((image) => image.id));
        } finally {
          // Admission can persist before its response fails; keep copies referenced by the durable event.
          await this.discardUnreferencedTransfer(targetStore, owner, measureWrite);
        }
      }, signal);
    }, signal);
  }

  private async discardUnreferencedTransfer(store: ConversationImageStore, owner: string, measureWrite: MeasureSaveWrite): Promise<void> {
    const metadata = await store.read();
    const unused = [];
    for (const image of metadata.images) {
      if (image.owner === owner && !await this.references.hasImageReference(store.conversationId, image.id)) unused.push(image);
    }
    if (unused.length === 0) return;
    const ids = new Set(unused.map((image) => image.id));
    const deleting = [...metadata.deleting ?? [], ...unused];
    const remaining = { ...metadata, images: metadata.images.filter((image) => !ids.has(image.id)) };
    await store.save({ ...remaining, deleting }, measureWrite);
    for (const image of deleting) await removePrivateImageCopy(store.cwd, store.path(image.fileName));
    delete remaining.deleting;
    await store.save(remaining, measureWrite);
  }

  async accept<T>(cwd: string, conversationId: string, owner: string, text: string, ids: readonly string[],
    accept: (placeholders: string[]) => Promise<T>): Promise<T> {
    const store = new ConversationImageStore(cwd, conversationId);
    return store.exclusiveForSave(async (attempt) => {
      const metadata = await store.read();
      for (const id of ids) {
        const image = metadata.images.find((image) => image.id === id);
        if (image === undefined || image.owner !== owner && !await this.references.hasImageReference(conversationId, id)) throw new ConversationError('unavailable_attachment');
      }
      const images = await resolveManagerImages(cwd, conversationId, ids);
      const referenced = selectReferencedImageAttachments(text, images.map((image) => ({ placeholder: image.placeholder,
        tempPath: image.path, fileName: basename(image.path) })));
      if (referenced.length !== images.length) throw new ConversationError('invalid_input');
      attempt.handOff();
      return accept(images.map(({ placeholder }) => placeholder));
    });
  }

  async release(cwd: string, conversationId: string, owner: string, isConnected: () => boolean = () => false): Promise<void> {
    const store = new ConversationImageStore(cwd, conversationId);
    await store.exclusiveForSave(async (attempt) => {
      if (isConnected()) return;
      let metadata = await store.read();
      const workflows = [];
      for (const workflow of metadata.workflows ?? []) {
        if (await hasTaskDirectory(workflow.repositoryDirectory, workflow.taskDirectory)) {
          workflows.push(workflow);
          continue;
        }
        const taskRoot = join(workflow.repositoryDirectory, '.takt', 'tasks');
        const taskSuffix = relative(taskRoot, workflow.taskDirectory);
        if (taskSuffix === '' || taskSuffix === '..' || taskSuffix.split(sep).length !== 1) throw new Error('Invalid manager image task directory');
        const fileNames = [...metadata.images, ...metadata.deleting ?? []].filter((image) => workflow.imageIds.includes(image.id)).map((image) => image.fileName);
        for (const [index, copy] of [{ root: workflow.repositoryDirectory, taskDirectory: workflow.taskDirectory }, ...workflow.copies].entries()) {
          const suffix = relative(copy.root, copy.taskDirectory);
          const parts = suffix.split(sep);
          if (parts.includes('..') || (index === 0 ? !suffix.startsWith(join('.takt', 'tasks') + sep)
            : suffix !== join('context', 'task'))) throw new Error('Invalid manager image copy directory');
          for (const fileName of fileNames) {
            await removePrivateImageCopy(copy.root, join(copy.taskDirectory, 'attachments', fileName), (path) =>
              attempt.write(() => unlink(path)));
          }
        }
      }
      if (metadata.workflows !== undefined) metadata = { ...metadata, workflows };
      const unused = [];
      for (const image of metadata.images) {
        if (image.owner === owner && !workflows.some((workflow) => workflow.imageIds.includes(image.id))
          && !await this.references.hasImageReference(conversationId, image.id, true)) unused.push(image);
      }
      const removed = new Set(unused.map((image) => image.id));
      const deleting = [...metadata.deleting ?? [], ...unused];
      // Persist removal from the published set before unlink, retaining failed deletions for recovery.
      metadata = { ...metadata, images: metadata.images.filter((image) => !removed.has(image.id)),
        ...(deleting.length === 0 ? {} : { deleting }) };
      await store.save(metadata, attempt.write);
      for (const image of deleting) await removePrivateImageCopy(cwd, store.path(image.fileName));
      if (metadata.deleting !== undefined) {
        const completed = { ...metadata };
        delete completed.deleting;
        await store.save(completed, attempt.measureWrite);
      }
    });
  }
}
