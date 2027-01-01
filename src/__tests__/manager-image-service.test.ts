import { join, relative, resolve, sep } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { conversationId } from '../infra/conversations/identity.js';
import { ManagerImageAttachments, managerImageDirectory, resolveManagerImages } from '../features/manager/imageAttachments.js';
import type { ConversationImageMetadata } from '../infra/conversations/imageAttachments.js';
import { FileAsyncLock, type DaemonSaveAttempt, type MeasureSaveWrite } from '../infra/daemon/lock.js';
import type { writePrivateFile } from '../infra/daemon/privateFile.js';

const state = vi.hoisted(() => ({
  metadata: { images: [], lastIndex: 0 } as ConversationImageMetadata,
  otherMetadata: new Map<string, ConversationImageMetadata>(),
  read: vi.fn(), save: vi.fn(), write: vi.fn(), ignore: vi.fn<typeof writePrivateFile>().mockResolvedValue(undefined),
  unlink: vi.fn(), lstat: vi.fn(), ensure: vi.fn(),
}));
vi.mock('node:fs/promises', () => ({ lstat: state.lstat, unlink: state.unlink }));
vi.mock('../infra/daemon/privateFile.js', async (original) => ({
  ...await original<typeof import('../infra/daemon/privateFile.js')>(),
  readPrivateFile: state.read, writeNewPrivateFile: state.write, writePrivateFile: state.ignore,
  preparePrivateFileWrite: (path: string, content: string, reportCommittedCleanupFailure: (error: unknown) => void) =>
    (signal: AbortSignal) => state.ignore(path, content, signal, { reportCommittedCleanupFailure }),
}));
vi.mock('../features/manager/conversationErrors.js', () => ({ ConversationError: class extends Error {
  constructor(readonly code: string) { super(code); }
} }));
vi.mock('../infra/task/taskStateReader.js', () => ({ hasTaskDirectory: async () => false }));
vi.mock('../infra/conversations/imageAttachments.js', async () => {
  const { join } = await import('node:path');
  return { ensureImageDirectory: state.ensure, ConversationImageStore: class {
    readonly root: string;
    readonly directory: string;
    constructor(readonly cwd: string, readonly conversationId: string) {
      this.root = join(cwd, '.takt', 'manager-images'); this.directory = join(this.root, conversationId);
    }
    read() { return Promise.resolve(structuredClone(state.otherMetadata.get(this.conversationId) ?? state.metadata)); }
    async save(value: ConversationImageMetadata, write: (action: (signal?: AbortSignal) => Promise<void>) => Promise<void>,
      phase?: 'reservation' | 'final') {
      await write(async (signal) => {
        signal?.throwIfAborted();
        await state.save(value);
        if (phase !== 'final') signal?.throwIfAborted();
      });
      if (state.otherMetadata.has(this.conversationId)) state.otherMetadata.set(this.conversationId, structuredClone(value));
      else state.metadata = structuredClone(value);
    }
    async savePending(value: ConversationImageMetadata, attempt: DaemonSaveAttempt, phase: 'reservation' | 'final') {
      await this.save(value, attempt.writePending, phase);
      if (phase === 'final') attempt.markCommitted();
    }
    path(name: string) { return join(this.directory, 'attachments', name); }
    exclusiveWithAcquisitionTimeout<T>(action: (measureWrite: MeasureSaveWrite) => Promise<T>, signal = new AbortController().signal) {
      return new FileAsyncLock().save([this.directory], { signal, operation: 'image-attachments', acquisitionOnly: true },
        ({ measureWrite }) => action(measureWrite));
    }
    exclusiveForSave<T>(action: (attempt: DaemonSaveAttempt) => Promise<T>, options?: { recoverCommittedReleaseIo?: true }) {
      return new FileAsyncLock().save([this.directory], { signal: new AbortController().signal, operation: 'image-attachments', ...options }, action);
    }
  } };
});
const cwd = resolve('/managed/repository');
const cid = conversationId({ kind: 'repository', repositoryDirectory: cwd });
const owner = '11111111-1111-4111-8111-111111111111';
const imageId = '22222222-2222-4222-8222-222222222222';
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const stored = () => ({ id: imageId, owner, placeholder: '[Image #1]', fileName: 'image-1.png' });
const path = (name = 'image-1.png') => join(cwd, '.takt', 'manager-images', cid, 'attachments', name);
const pause = (milliseconds: number) => new Promise<void>((resolve) => { setTimeout(resolve, milliseconds); });
beforeEach(() => {
  vi.spyOn(FileAsyncLock.prototype, 'acquire').mockResolvedValue(async () => {});
  vi.clearAllMocks(); state.metadata = { images: [], lastIndex: 0 };
  state.otherMetadata.clear();
  state.read.mockReset().mockResolvedValue(png); state.write.mockReset().mockResolvedValue(undefined);
  state.save.mockReset().mockResolvedValue(undefined); state.unlink.mockReset().mockResolvedValue(undefined);
  state.ensure.mockReset().mockImplementation(async (root: string, components: string[]) => join(root, ...components));
  state.lstat.mockReset().mockResolvedValue({ isDirectory: () => true, isSymbolicLink: () => false });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

it.each([29_000, 31_000])('prepares one image when the first source read takes %i ms', async (duration) => {
  vi.useFakeTimers();
  state.read.mockImplementationOnce(async () => {
    await pause(duration);
    return png;
  });
  const service = new ManagerImageAttachments({ hasImageReference: async () => false });
  const preparing = service.prepare(cwd, cid, owner, join(cwd, '.takt', 'tmp', 'images', 'image-1.png'));
  await vi.advanceTimersByTimeAsync(duration);
  if (duration === 31_000) {
    expect(state.metadata).toEqual({ images: [], lastIndex: 0 });
    expect(state.ignore).not.toHaveBeenCalled();
    expect(state.write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect((await preparing).placeholder).toBe('[Image #1]');
  expect(state.metadata.images).toHaveLength(1);
  expect(state.write).toHaveBeenCalledOnce();
});

it('retries number reservation under the same lock after its deadline', async () => {
  vi.useFakeTimers();
  state.save.mockImplementationOnce(() => pause(31_000));
  const service = new ManagerImageAttachments({ hasImageReference: async () => false });
  const preparing = service.prepare(cwd, cid, owner, join(cwd, '.takt', 'tmp', 'images', 'image-1.png'));
  await vi.advanceTimersByTimeAsync(31_000);
  expect(state.metadata).toEqual({ images: [], lastIndex: 0 });
  expect(state.write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect((await preparing).placeholder).toBe('[Image #1]');
  expect(state.ignore).toHaveBeenCalledOnce();
  expect(state.write).toHaveBeenCalledOnce();
  expect(state.metadata.images).toHaveLength(1);
  expect(state.save.mock.calls.slice(0, 2)).toEqual([[{ images: [], lastIndex: 1 }], [{ images: [], lastIndex: 1 }]]);
});

it('preserves repository and workspace image directories', async () => {
  expect(await managerImageDirectory({ kind: 'repository', repositoryDirectory: cwd }, '/config')).toBe(cwd);
  expect(await managerImageDirectory({ kind: 'workspace', workspaceId: owner }, '/config')).toBe(join('/config', 'workspaces', owner));
  expect(state.ensure).toHaveBeenCalledWith('/config', ['workspaces', owner]);
});

it('resolves a director image directory under the global configuration', async () => {
  const directory = await managerImageDirectory({ kind: 'daemon' }, '/config');
  expect(directory).not.toBe('/config');
  expect(relative('/config', directory).split(sep)).not.toContain('..');
});

it('publishes a new image reference only after its bytes and metadata are saved', async () => {
  const references = { hasImageReference: vi.fn(async () => false) };
  const saved = await new ManagerImageAttachments(references).prepare(cwd, cid, owner, join(cwd, '.takt', 'tmp', 'images', 'source', 'attachments', 'image-1.png'));
  expect(saved).toEqual({ id: expect.any(String), placeholder: '[Image #1]', path: path() });
  expect(state.write).toHaveBeenCalledExactlyOnceWith(path(), png, expect.any(AbortSignal));
  expect(state.ignore).toHaveBeenCalledWith(join(cwd, '.takt', 'manager-images', cid, '.gitignore'), '*\n', expect.any(AbortSignal),
    { reportCommittedCleanupFailure: expect.any(Function) });
  expect(state.save.mock.calls).toEqual([
    [{ images: [], lastIndex: 1 }],
    [{ images: [{ ...stored(), id: saved.id }], lastIndex: 1 }],
  ]);
  expect(state.save.mock.invocationCallOrder[0]).toBeLessThan(state.write.mock.invocationCallOrder[0]!);
  expect(state.write.mock.invocationCallOrder[0]).toBeLessThan(state.save.mock.invocationCallOrder[1]!);
});

it('does not write image bytes or publish a reference when number reservation fails', async () => {
  const failure = new Error('number reservation unavailable'); state.save.mockRejectedValueOnce(failure);
  const images = new ManagerImageAttachments({ hasImageReference: async () => false });
  await expect(images.prepare(cwd, cid, owner, join(cwd, '.takt', 'tmp', 'images', 'source', 'image.png'))).rejects.toBe(failure);
  expect(state.save).toHaveBeenCalledExactlyOnceWith({ images: [], lastIndex: 1 });
  expect(state.write).not.toHaveBeenCalled();
  expect(state.unlink).not.toHaveBeenCalled();
  expect(state.metadata).toEqual({ images: [], lastIndex: 0 });
});

it('removes newly written bytes and keeps the reserved number when metadata publication fails', async () => {
  const failure = new Error('metadata publication unavailable');
  state.save.mockResolvedValueOnce(undefined).mockRejectedValueOnce(failure);
  const images = new ManagerImageAttachments({ hasImageReference: async () => false });
  await expect(images.prepare(cwd, cid, owner, join(cwd, '.takt', 'tmp', 'images', 'source', 'image.png'))).rejects.toBe(failure);
  expect(state.write).toHaveBeenCalledExactlyOnceWith(path(), png, expect.any(AbortSignal));
  expect(state.unlink).toHaveBeenCalledExactlyOnceWith(path());
  expect(state.save.mock.calls).toEqual([
    [{ images: [], lastIndex: 1 }],
    [{ images: [{ ...stored(), id: expect.any(String) }], lastIndex: 1 }],
  ]);
  expect(state.save.mock.invocationCallOrder[0]).toBeLessThan(state.write.mock.invocationCallOrder[0]!);
  expect(state.write.mock.invocationCallOrder[0]).toBeLessThan(state.save.mock.invocationCallOrder[1]!);
  expect(state.save.mock.invocationCallOrder[1]).toBeLessThan(state.unlink.mock.invocationCallOrder[0]!);
  expect(state.metadata).toEqual({ images: [], lastIndex: 1 });
});

it('rejects an image belonging to another connection before invoking message admission', async () => {
  state.metadata = { images: [stored()], lastIndex: 1 };
  const references = { hasImageReference: vi.fn(async () => false) }; const accept = vi.fn();
  await expect(new ManagerImageAttachments(references).accept(cwd, cid, imageId, '[Image #1]', [imageId], accept))
    .rejects.toMatchObject({ code: 'unavailable_attachment' });
  expect(references.hasImageReference).toHaveBeenCalledExactlyOnceWith(cid, imageId);
  expect(accept).not.toHaveBeenCalled();
});

it('admits an image accepted earlier in the same conversation on a new connection', async () => {
  state.metadata = { images: [stored()], lastIndex: 1 };
  const accept = vi.fn(async () => ({ kind: 'accepted' }));
  const images = new ManagerImageAttachments({ hasImageReference: async () => true });
  expect(await images.accept(cwd, cid, imageId, 'Inspect [Image #1]', [imageId], accept)).toEqual({ kind: 'accepted' });
  expect(accept).toHaveBeenCalledOnce();
});

it.each(['validation', 'admission'] as const)('hands off to image event admission once after slow %s', async (boundary) => {
  vi.useFakeTimers();
  state.metadata = { images: [stored()], lastIndex: 1 };
  if (boundary === 'validation') state.read.mockImplementationOnce(async () => { await pause(31_000); return png; });
  const accept = vi.fn(async () => {
    if (boundary === 'admission') await pause(31_000);
    return { kind: 'accepted' };
  });
  const service = new ManagerImageAttachments({ hasImageReference: async () => false });
  const accepting = service.accept(cwd, cid, owner, '[Image #1]', [imageId], accept);
  await vi.advanceTimersByTimeAsync(31_000);
  if (boundary === 'validation') {
    expect(accept).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(await accepting).toEqual({ kind: 'accepted' });
  expect(accept).toHaveBeenCalledOnce();
});

it.each(['before-deletion', 'after-deletion', 'missing-copy'] as const)('releases a workflow image with a slow step %s', async (boundary) => {
  vi.useFakeTimers();
  const taskDirectory = join(cwd, '.takt', 'tasks', 'finished-task');
  const copy = join(taskDirectory, 'attachments', 'image-1.png');
  state.metadata = { images: [stored()], lastIndex: 1,
    workflows: [{ id: owner, repositoryDirectory: cwd, taskDirectory, imageIds: [imageId], copies: [] }] };
  const directory = { isDirectory: () => true, isSymbolicLink: () => false };
  if (boundary === 'before-deletion') {
    state.lstat.mockImplementationOnce(async () => { await pause(31_000); return directory; });
  } else if (boundary === 'missing-copy') {
    state.unlink.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'ENOENT' }));
  }
  const references = vi.fn(async () => false);
  if (boundary !== 'before-deletion') references.mockImplementationOnce(async () => { await pause(31_000); return false; });
  const releasing = new ManagerImageAttachments({ hasImageReference: references }).release(cwd, cid, owner);
  await vi.advanceTimersByTimeAsync(31_000);
  if (boundary !== 'after-deletion') {
    expect(state.metadata.images).toEqual([stored()]);
    expect(state.save).not.toHaveBeenCalled();
    if (boundary === 'before-deletion') expect(state.unlink).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
  }
  await releasing;
  expect(state.metadata).toEqual({ images: [], lastIndex: 1, workflows: [] });
  expect(state.unlink.mock.calls).toEqual(boundary === 'missing-copy' ? [[copy], [copy], [path()]] : [[copy], [path()]]);
  expect(state.save).toHaveBeenCalledTimes(2);
});

it('retains accepted and other-owner images while unpublishing and deleting only this connection unused image', async () => {
  const acceptedId = '33333333-3333-4333-8333-333333333333';
  const accepted = { ...stored(), id: acceptedId, placeholder: '[Image #2]', fileName: 'image-2.png' };
  const other = { ...stored(), id: '44444444-4444-4444-8444-444444444444', owner: imageId, placeholder: '[Image #3]', fileName: 'image-3.png' };
  state.metadata = { images: [stored(), accepted, other], lastIndex: 3 };
  await new ManagerImageAttachments({ hasImageReference: async (_cid, id) => id === acceptedId }).release(cwd, cid, owner);
  expect(state.metadata).toEqual({ images: [accepted, other], lastIndex: 3 });
  expect(state.unlink).toHaveBeenCalledExactlyOnceWith(path());
  expect(state.save.mock.invocationCallOrder[0]).toBeLessThan(state.unlink.mock.invocationCallOrder[0]!);
});

it('keeps a failed deletion unavailable and retries removing its bytes after reconstruction', async () => {
  state.metadata = { images: [stored()], lastIndex: 1 };
  const references = { hasImageReference: vi.fn(async () => false) };
  const failure = new Error('image removal failed');
  state.unlink.mockRejectedValueOnce(failure);
  const images = new ManagerImageAttachments(references);

  await expect(images.release(cwd, cid, owner)).rejects.toBe(failure);
  await expect(resolveManagerImages(cwd, cid, [imageId])).rejects.toThrow();
  const accept = vi.fn(async () => undefined);
  await expect(images.accept(cwd, cid, owner, '[Image #1]', [imageId], accept)).rejects.toThrow();
  expect(accept).not.toHaveBeenCalled();

  await new ManagerImageAttachments(references).release(cwd, cid, owner);

  expect(state.unlink.mock.calls).toEqual([[path()], [path()]]);
  await expect(resolveManagerImages(cwd, cid, [imageId])).rejects.toThrow();
  expect(state.metadata.lastIndex).toBe(1);
});

it('does not delete or unpublish an image when checking its references fails', async () => {
  state.metadata = { images: [stored()], lastIndex: 1 };
  const failure = new Error('reference records unreadable');
  const images = new ManagerImageAttachments({ hasImageReference: async () => { throw failure; } });

  await expect(images.release(cwd, cid, owner)).rejects.toBe(failure);

  expect(state.unlink).not.toHaveBeenCalled();
  expect(state.save).not.toHaveBeenCalled();
  expect(await resolveManagerImages(cwd, cid, [imageId])).toEqual([
    { id: imageId, placeholder: '[Image #1]', path: path() },
  ]);
});

it('keeps connected drafts during cleanup and removes them after their owner disconnects', async () => {
  const other = { ...stored(), id: '33333333-3333-4333-8333-333333333333', owner: imageId,
    placeholder: '[Image #2]', fileName: 'image-2.png' };
  state.metadata = { images: [stored(), other], lastIndex: 2 };
  const images = new ManagerImageAttachments({ hasImageReference: async () => false });

  await images.cleanup(cwd, cid, () => [imageId]);
  expect(state.metadata.images).toEqual([other]);
  expect(state.unlink).toHaveBeenCalledExactlyOnceWith(path());

  await images.cleanup(cwd, cid, () => []);
  expect(state.metadata.images).toEqual([]);
  expect(state.unlink.mock.calls).toEqual([[path()], [path('image-2.png')]]);
});

it('renews startup progress after each owner cleanup succeeds', async () => {
  const other = { ...stored(), id: '33333333-3333-4333-8333-333333333333', owner: imageId,
    placeholder: '[Image #2]', fileName: 'image-2.png' };
  state.metadata = { images: [stored(), other], lastIndex: 2 };
  const images = new ManagerImageAttachments({ hasImageReference: async () => false });
  const remaining: string[][] = [];
  let now = 0;
  let deadline = 159_000;
  const progress = async () => {
    remaining.push(state.metadata.images.map((image) => image.id));
    deadline = now + 159_000;
  };
  state.save.mockImplementation(async () => {
    now += 40_000;
    if (now >= deadline) throw new Error('Startup deadline reached during image cleanup');
  });

  await images.cleanup(cwd, cid, () => [], progress);
  expect(remaining).toEqual([[other.id], []]);
  expect(state.unlink.mock.calls).toEqual([[path()], [path('image-2.png')]]);
});

it('checks current connection owners after reading image metadata', async () => {
  state.metadata = { images: [stored()], lastIndex: 1 };
  const images = new ManagerImageAttachments({ hasImageReference: async () => false });
  let connected: string[] = [];
  const cleanup = images.cleanup(cwd, cid, () => connected);
  connected = [owner];

  await cleanup;

  expect(state.metadata.images).toEqual([stored()]);
  expect(state.unlink).not.toHaveBeenCalled();
});

it('rejects unavailable image bytes when resolving an existing ID and returns nothing for no IDs', async () => {
  state.metadata = { images: [stored()], lastIndex: 1 }; state.read.mockResolvedValue(undefined);
  await expect(resolveManagerImages(cwd, cid, [imageId])).rejects.toMatchObject({ code: 'unavailable_attachment' });
  expect(await resolveManagerImages(cwd, cid, [])).toEqual([]);
});

it.each([1, 3])('validates %i images one at a time and returns every reference in input order', async (count) => {
  const images = Array.from({ length: count }, (_, index) => ({ ...stored(), id: `00000000-0000-4000-8000-00000000000${index + 1}`,
    placeholder: `[Image #${index + 1}]`, fileName: `image-${index + 1}.png` }));
  state.metadata = { images, lastIndex: count };
  const selected = [...images].reverse();
  let active = 0;
  let maximum = 0;
  state.read.mockImplementation(async () => {
    active++;
    maximum = Math.max(maximum, active);
    await new Promise<void>((resolve) => setImmediate(resolve));
    active--;
    return png;
  });

  const references = await resolveManagerImages(cwd, cid, selected.map((image) => image.id));

  expect(references).toEqual(selected.map((image) => ({ id: image.id, placeholder: image.placeholder, path: path(image.fileName) })));
  expect(state.read.mock.calls.map(([file]) => file)).toEqual(selected.map((image) => path(image.fileName)));
  expect(maximum).toBe(1);
  expect(active).toBe(0);
});

it('copies received images with new references while retaining a durably admitted copy', async () => {
  const source = { cwd: resolve('/managed/director'), conversationId: conversationId({ kind: 'daemon' }) };
  const target = { cwd, conversationId: cid };
  state.otherMetadata.set(source.conversationId, { images: [stored()], lastIndex: 1 });
  state.metadata = { images: [stored()], lastIndex: 1 };
  const admitted = new Set<string>();
  const references = { hasImageReference: vi.fn(async (conversation: string, id: string) =>
    conversation === source.conversationId ? id === imageId : admitted.has(id)) };
  const accept = vi.fn(async (text: string, ids: string[]) => {
    expect(text).toBe('Inspect [Image #2]');
    expect(ids).toHaveLength(1);
    for (const id of ids) admitted.add(id);
    return { kind: 'accepted' as const, eventId: 'event', operationId: 'operation', acceptedSequence: 1 };
  });

  const result = await new ManagerImageAttachments(references).acceptTransfer(source, target,
    'Inspect [Image #1]', [imageId], new AbortController().signal, accept);

  expect(result).toMatchObject({ kind: 'accepted' });
  expect(accept).toHaveBeenCalledOnce();
  expect(state.metadata.images).toHaveLength(2);
  expect(state.metadata.images[0]).toEqual(stored());
  expect(state.metadata.images[1]).toMatchObject({ id: [...admitted][0], placeholder: '[Image #2]', fileName: 'image-2.png' });
  expect(state.write).toHaveBeenCalledExactlyOnceWith(path('image-2.png'), png);
  expect(state.unlink).not.toHaveBeenCalled();
  expect(state.otherMetadata.get(source.conversationId)).toEqual({ images: [stored()], lastIndex: 1 });
});

it('rejects an unreceived source image without creating a target copy or calling admission', async () => {
  const source = { cwd: resolve('/managed/director'), conversationId: conversationId({ kind: 'daemon' }) };
  state.otherMetadata.set(source.conversationId, { images: [stored()], lastIndex: 1 });
  const accept = vi.fn();

  await expect(new ManagerImageAttachments({ hasImageReference: async () => false }).acceptTransfer(source,
    { cwd, conversationId: cid }, 'Inspect', [imageId], new AbortController().signal, accept))
    .rejects.toMatchObject({ code: 'unavailable_attachment' });

  expect(accept).not.toHaveBeenCalled();
  expect(state.write).not.toHaveBeenCalled();
  expect(state.metadata.images).toEqual([]);
});

it('discards an unreferenced transfer after rejection while preserving existing images and reserved numbering', async () => {
  const source = { cwd: resolve('/managed/director'), conversationId: conversationId({ kind: 'daemon' }) };
  state.otherMetadata.set(source.conversationId, { images: [stored()], lastIndex: 1 });
  state.metadata = { images: [stored()], lastIndex: 1 };
  const images = new ManagerImageAttachments({ hasImageReference: async (conversation) => conversation === source.conversationId });
  const accept = vi.fn(async () => ({ kind: 'rejected' as const, reason: 'storage' as const }));

  expect(await images.acceptTransfer(source, { cwd, conversationId: cid }, 'Inspect', [imageId], new AbortController().signal, accept))
    .toEqual({ kind: 'rejected', reason: 'storage' });

  expect(accept).toHaveBeenCalledOnce();
  expect(state.metadata).toEqual({ images: [stored()], lastIndex: 2 });
  expect(state.unlink).toHaveBeenCalledExactlyOnceWith(path('image-2.png'));
  expect(state.otherMetadata.get(source.conversationId)).toEqual({ images: [stored()], lastIndex: 1 });
});
