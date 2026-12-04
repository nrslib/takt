import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDirectorTurnExecutor } from '../features/director/turnExecutor.js';
import { createSessionImageAttachmentStore } from '../features/interactive/imageAttachments.js';
import { ManagerImageAttachments, managerImageDirectory, resolveManagerImages } from '../features/manager/imageAttachments.js';
import { createTuiConversationPort } from '../features/manager/tuiConversationPort.js';
import type { ConversationCommand } from '../features/manager/conversationPort.js';
import type { ConversationRuntime } from '../features/manager/conversationRuntime.js';
import { getGlobalConfigDir } from '../infra/config/paths.js';
import { conversationId } from '../infra/conversations/identity.js';
import { ConversationImageStore } from '../infra/conversations/imageAttachments.js';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import { FileEventStore } from '../infra/daemon/eventStore.js';
import * as adapters from '../infra/providers/mcp/index.js';
import type { ProviderAgent } from '../infra/providers/types.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';
import { makeProvider } from './test-helpers.js';

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const assignment = { kind: 'daemon' } as const;
const id = conversationId(assignment);
const actor = { namespace: 'local', id: 'operator' };
const success = { persona: 'director', status: 'done' as const, content: 'Reviewed', timestamp: new Date(), sessionId: 'director-session' };
let daemon: Awaited<ReturnType<typeof conversationDaemon>> | undefined;

beforeEach(() => {
  vi.spyOn(adapters, 'createMcpAdapter').mockReturnValue({ validate: vi.fn(),
    prepare: async () => ({ async dispose() {} }), classifyFailure: () => ({ category: 'provider_error' }) });
});
afterEach(async () => { await daemon?.close(); daemon = undefined; vi.restoreAllMocks(); });

async function fixture(saved = directorConversationRecord()) {
  const config = getGlobalConfigDir();
  await writeFile(join(config, 'config.yaml'), 'provider: mock\nlanguage: en\n');
  await new ConversationStateStore(config).create(saved);
  // 受付の結果に依存せず下流の消費と寿命を検証するため、保存済み画像を用意する。
  const root = join(config, 'director');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const temporary = createSessionImageAttachmentStore(root);
  const source = await temporary.saveImage(png, 'image/png');
  const call = vi.fn<ProviderAgent['call']>().mockResolvedValue(success);
  const executor = createDirectorTurnExecutor({ cwd: config, systemPrompt: 'Director', ctx: {
    provider: makeProvider({ supportsNativeImageInput: true, setup: () => ({ call }) }),
    providerType: 'claude', model: undefined, lang: 'en',
  } }, { type: 'http', url: 'http://127.0.0.1:12345/' });
  let contextKey = saved.contextKey ?? 'director-images';
  const runtime: ConversationRuntime = { async resolve() {
    return { provider: 'claude', model: null, language: 'en', contextKey, executor };
  }, async close() {} };
  daemon = await conversationDaemon(config, runtime);
  const current = daemon;
  const images = new ManagerImageAttachments(current.events);
  const selected = await createTuiConversationPort(config, { async deliver() { return { kind: 'delivered' }; } }).resolve(assignment);
  const open = async () => {
    const opened = await current.input.open(selected, { async deliver() { return { kind: 'delivered' }; } });
    opened.read.cancel();
    return opened;
  };
  const submit = (owner: string, command: ConversationCommand) => current.input.submit({ attachmentId: owner,
    requestId: randomUUID(), speaker: actor, command });
  const dispatch = (text: string, imageAttachmentIds?: string[]) => current.dispatcher.accept({ eventId: randomUUID(),
    requestId: randomUUID(), conversationId: id, source: 'tui', occurredAt: new Date().toISOString(), event: {
      kind: 'human_command', command: { kind: 'message', text, ...(imageAttachmentIds === undefined ? {} : { imageAttachmentIds }) }, speaker: actor,
    } });
  return { config, root, source, temporary, call, images, open, submit, dispatch, daemon: current,
    changeContext() { contextKey = 'changed-context'; } };
}

it('accepts director image bytes through preparation and submission and delivers them to the provider', async () => {
  const f = await fixture();
  const opened = await f.open();
  const root = await managerImageDirectory(assignment, f.config);
  expect(relative(f.config, root).split(sep)).not.toContain('..');
  expect(root).not.toBe(f.config);
  const image = await f.daemon.input.prepareImage({ attachmentId: opened.attachmentId, sourcePath: f.source.tempPath });
  expect(await readFile(image.path)).toEqual(png);
  expect(relative(root, image.path).split(sep)).not.toContain('..');
  expect(await f.submit(opened.attachmentId, { kind: 'message', text: 'Inspect ' + image.placeholder,
    imageAttachmentIds: [image.id] })).toMatchObject({ kind: 'accepted' });
  await f.daemon.settled();
  expect(f.call).toHaveBeenCalledOnce();
  expect(f.call.mock.calls[0]![1].imageAttachments).toEqual([image]);
  expect(await readFile(image.path)).toEqual(png);
  f.temporary.cleanup();
});

it('assigns a different number on a second director connection without changing the first saved image', async () => {
  const f = await fixture();
  const first = await f.open();
  const second = await f.open();
  const a = await f.daemon.input.prepareImage({ attachmentId: first.attachmentId, sourcePath: f.source.tempPath });
  const otherBytes = Buffer.concat([png, Buffer.from('second image')]);
  const sourceB = await f.temporary.saveImage(otherBytes, 'image/png');
  const b = await f.daemon.input.prepareImage({ attachmentId: second.attachmentId, sourcePath: sourceB.tempPath });
  expect(a.placeholder).toBe('[Image #1]');
  expect(b.placeholder).toBe('[Image #2]');
  expect(a.id).not.toBe(b.id);
  expect(await resolveManagerImages(f.root, id, [a.id, b.id])).toEqual([a, b]);
  expect(await readFile(a.path)).toEqual(png);
  expect(await readFile(b.path)).toEqual(otherBytes);
  f.temporary.cleanup();
});

it('rejects another connection unused image without admitting a director message', async () => {
  const f = await fixture();
  const first = await f.open();
  const second = await f.open();
  const image = await f.images.prepare(f.root, id, first.attachmentId, f.source.tempPath);
  await expect(f.submit(second.attachmentId, { kind: 'message', text: image.placeholder, imageAttachmentIds: [image.id] }))
    .rejects.toMatchObject({ code: 'unavailable_attachment' });
  expect(await f.daemon.events.readTurns(id)).toEqual([]);
  expect(f.call).not.toHaveBeenCalled();
  f.temporary.cleanup();
});

it('keeps an interrupted director image through cleanup and delivers the same bytes on the next turn', async () => {
  const f = await fixture();
  const opened = await f.open();
  const image = await f.images.prepare(f.root, id, opened.attachmentId, f.source.tempPath);
  f.call.mockImplementationOnce(async (_prompt, options) => new Promise((_resolve, reject) => {
    options.abortSignal!.addEventListener('abort', () => reject(options.abortSignal!.reason), { once: true });
  }));
  const admission = await f.dispatch('Interrupted ' + image.placeholder, [image.id]);
  expect(admission.kind).toBe('accepted');
  await vi.waitFor(() => expect(f.call).toHaveBeenCalledOnce());
  const snapshot = await f.daemon.dispatcher.snapshot(id);
  const operationId = snapshot.operationId!;
  const generation = snapshot.generation!;
  snapshot.cancel();
  expect(await f.daemon.dispatcher.control({ kind: 'interrupt', conversationId: id,
    operationId, generation })).toEqual({ kind: 'interrupted' });
  await f.daemon.settled();
  expect((await new ConversationStateStore(f.config).read(id))!.state).toMatchObject({
    interruptedMessage: 'Interrupted ' + image.placeholder, interruptedImageAttachmentIds: [image.id],
  });
  f.daemon.input.detach(opened.attachmentId);
  await f.images.cleanup(f.root, id, () => []);
  expect(await readFile(image.path)).toEqual(png);

  const resumed = await f.open();
  expect(await f.submit(resumed.attachmentId, { kind: 'message', text: 'Continue' })).toMatchObject({ kind: 'accepted' });
  await f.daemon.settled();
  expect(f.call).toHaveBeenCalledTimes(2);
  const [prompt, options] = f.call.mock.calls[1]!;
  expect(prompt).toContain('Interrupted ' + image.placeholder);
  expect(options.imageAttachments).toEqual([image]);
  expect(await readFile(options.imageAttachments![0]!.path)).toEqual(png);
  expect((await f.daemon.store.read(id))!.state).toMatchObject({ interruptedMessage: null, interruptedImageAttachmentIds: [] });
  f.temporary.cleanup();
});

it('retains the first image added to a saved director session until /clear releases it', async () => {
  const saved = { ...directorConversationRecord(), provider: 'claude', contextKey: 'director-images', sessionId: 'existing-director-session' };
  const f = await fixture(saved);
  const opened = await f.open();
  const image = await f.images.prepare(f.root, id, opened.attachmentId, f.source.tempPath);
  expect(await f.dispatch('Inspect ' + image.placeholder, [image.id])).toMatchObject({ kind: 'accepted' });
  await f.daemon.settled();
  expect(f.call).toHaveBeenCalledOnce();
  expect(f.call.mock.calls[0]![1].sessionId).toBe('existing-director-session');
  expect((await f.daemon.store.read(id))!.state.session.imageAttachmentIds).toEqual([image.id]);
  await f.images.cleanup(f.root, id, () => []);
  expect(await readFile(image.path)).toEqual(png);

  await f.dispatch('/clear');
  await f.daemon.settled();
  await f.images.cleanup(f.root, id, () => []);
  await expect(readFile(image.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(f.call).toHaveBeenCalledOnce();
  f.temporary.cleanup();
});

it('releases a director session image after its runtime context changes', async () => {
  const f = await fixture();
  const opened = await f.open();
  const image = await f.images.prepare(f.root, id, opened.attachmentId, f.source.tempPath);
  await f.dispatch('Inspect ' + image.placeholder, [image.id]);
  await f.daemon.settled();
  await f.images.cleanup(f.root, id, () => []);
  expect(await readFile(image.path)).toEqual(png);
  f.changeContext();
  await f.dispatch('New context');
  await f.daemon.settled();
  expect(f.call).toHaveBeenCalledTimes(2);
  expect(f.call.mock.calls.at(-1)![1].sessionId).toBeUndefined();
  await f.images.cleanup(f.root, id, () => []);
  await expect(readFile(image.path)).rejects.toMatchObject({ code: 'ENOENT' });
  f.temporary.cleanup();
});

it('clears director session image references when the provider rejects resumption', async () => {
  const f = await fixture();
  const opened = await f.open();
  const image = await f.images.prepare(f.root, id, opened.attachmentId, f.source.tempPath);
  await f.dispatch('Inspect ' + image.placeholder, [image.id]);
  await f.daemon.settled();
  f.call.mockResolvedValueOnce({ ...success, status: 'error', failureCategory: 'session_continuation_unsupported' })
    .mockResolvedValueOnce({ ...success, sessionId: undefined });
  await f.dispatch('Resume');
  await f.daemon.settled();
  expect(f.call).toHaveBeenCalledTimes(3);
  expect((await f.daemon.store.read(id))!.state.session).toMatchObject({ sessionId: null, imageAttachmentIds: [] });
  await f.images.cleanup(f.root, id, () => []);
  await expect(readFile(image.path)).rejects.toMatchObject({ code: 'ENOENT' });
  f.temporary.cleanup();
});

it('keeps connected director drafts during cleanup and releases them on detach', async () => {
  const f = await fixture();
  const opened = await f.open();
  const image = await f.daemon.input.prepareImage({ attachmentId: opened.attachmentId, sourcePath: f.source.tempPath });
  await f.images.cleanup(f.root, id, () => f.daemon.input.connectedImageOwners(id));
  expect(await readFile(image.path)).toEqual(png);
  f.daemon.input.detach(opened.attachmentId);
  await f.daemon.input.close();
  await expect(readFile(image.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await new ConversationImageStore(f.root, id).read()).images).toEqual([]);
  f.temporary.cleanup();
});

it('retains a queued director image during cleanup before dispatch starts', async () => {
  const f = await fixture();
  const owner = randomUUID();
  const image = await f.images.prepare(f.root, id, owner, f.source.tempPath);
  const events = new FileEventStore(f.config);
  await events.accept({ eventId: randomUUID(), requestId: randomUUID(), conversationId: id, operationId: randomUUID(),
    acceptedSequence: 1, lane: 'human', source: 'tui', occurredAt: new Date().toISOString(), event: {
      kind: 'human_command', command: { kind: 'message', text: image.placeholder, imageAttachmentIds: [image.id] }, speaker: actor,
    } });
  await new ManagerImageAttachments(events).cleanup(f.root, id, () => []);
  expect(await resolveManagerImages(f.root, id, [image.id])).toEqual([image]);
  expect(await readFile(image.path)).toEqual(png);
  f.temporary.cleanup();
});
