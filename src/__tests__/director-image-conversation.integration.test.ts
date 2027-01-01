import { randomUUID } from 'node:crypto';
import * as files from 'node:fs/promises';
import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, relative, sep } from 'node:path';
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
import { loadTemplate } from '../shared/prompts/index.js';
import { conversationDaemon } from './helpers/conversation-daemon.js';
import { directorConversationRecord } from './helpers/conversation-fixtures.js';
import { makeProvider } from './test-helpers.js';
import { createDaemonStateRequests } from '../features/daemon/stateRequests.js';
import { DaemonConversations } from '../features/daemon/conversationState.js';
import { DaemonRouting } from '../features/daemon/routing.js';
import { DaemonNotifications } from '../infra/daemon/notifications.js';
import { registerProject } from '../infra/config/global/projectRegistry.js';
import { createWorkspace } from '../infra/config/global/workspaceRegistry.js';
import { createManagerTurnExecutor } from '../features/manager/turnExecutor.js';
import type { AcceptedEvent, Admission, EventInput } from '../core/daemon/events.js';
import { createTurnBusiness } from '../features/daemonTurn/turnBusiness.js';
import * as directorRuntime from '../features/director/conversationRuntime.js';
import * as conversationService from '../features/manager/conversationService.js';
import type { DirectorStateActions } from '../features/director/mcp.js';
import * as privateFiles from '../infra/daemon/privateFile.js';
import { deferred } from './helpers/daemon-turn.js';
import { FileAsyncLock } from '../infra/daemon/lock.js';
import { installDaemonErrorLog } from '../infra/daemon/diagnostics.js';
import { DaemonLogger } from '../infra/daemon/logger.js';

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof files>() }));
vi.mock('../infra/task/repositoryDirectory.js', async (original) => ({
  ...await original<typeof import('../infra/task/repositoryDirectory.js')>(),
  resolveGitRepositoryDirectory: async (directory: string) => directory,
}));

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const assignment = { kind: 'daemon' } as const;
const id = conversationId(assignment);
const actor = { namespace: 'local', id: 'operator' };
const success = { persona: 'director', status: 'done' as const, content: 'Reviewed', timestamp: new Date(), sessionId: 'director-session' };
let daemon: Awaited<ReturnType<typeof conversationDaemon>> | undefined;
const transferCleanups: Array<() => Promise<void>> = [];

beforeEach(() => {
  vi.spyOn(adapters, 'createMcpAdapter').mockReturnValue({ validate: vi.fn(),
    prepare: async () => ({ async dispose() {} }), classifyFailure: () => ({ category: 'provider_error' }) });
});
afterEach(async () => {
  vi.useRealTimers();
  await daemon?.close(); daemon = undefined;
  for (const cleanup of transferCleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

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

it.each(['single', 'batch'] as const)('delivers the image and $mode proposal metadata in the same Director turn', async (mode) => {
  const f = await fixture();
  const opened = await f.open();
  const image = await f.daemon.input.prepareImage({ attachmentId: opened.attachmentId, sourcePath: f.source.tempPath });
  const goalProposalRequest = mode === 'single' ? { mode } : { mode, comment: 'One proposal per Issue' };
  try {
    expect(await f.submit(opened.attachmentId, {
      kind: 'message', text: `Prepare the requested proposal.\n\n${image.placeholder}`, goalProposalRequest, requestProposal: true,
      ...(mode === 'batch' ? { requestProposalBatch: true } : { display: false }), imageAttachmentIds: [image.id],
    })).toMatchObject({ kind: 'accepted' });
    await f.daemon.settled();
    expect(f.call).toHaveBeenCalledOnce();
    const [prompt, options] = f.call.mock.calls[0]!;
    const humanBody = prompt.split('\n\nImage attachments: ')[0]!.split('\n\n').at(-1)!;
    expect(JSON.parse(humanBody)).toMatchObject({ goalProposalRequest, requestProposal: true });
    expect(options.imageAttachments).toEqual([image]);
    expect(await readFile(image.path)).toEqual(png);
    // The Web first page reads saved events instead of the full TUI history.
    await vi.waitFor(async () => {
      const page = await f.daemon.conversations.snapshot(id, { toolHistory: false, webHistory: { kind: 'page' } });
      const entries = [];
      for await (const entry of page.items) entries.push(entry);
      page.complete();
      expect(entries.find((entry) => entry.kind === 'user_message')).toMatchObject({
        goalProposalRequest, proposalImages: [image.placeholder], ...(mode === 'single' ? { message: '' } : {}),
      });
    });
  } finally {
    f.temporary.cleanup();
  }
});

it.each(['metadata', 'body', 'wait', 'retry'] as const)('records the time spent on image preparation at the %s boundary', async (boundary) => {
  const f = await fixture();
  const opened = await f.open();
  const store = new ConversationImageStore(f.root, id);
  const path = join(store.directory, '.lock');
  const privateMarker = 'private-image-test-content';
  const bytes = Buffer.concat([png, Buffer.from(privateMarker)]);
  const source = await f.temporary.saveImage(bytes, 'image/png');
  const logger = new DaemonLogger(f.config);
  const restoreLog = installDaemonErrorLog((message) => logger.write('error', message), (message) => logger.write('info', message));
  let unlock: (() => Promise<void>) | undefined;
  let delayedWrite: { mockRestore(): void } | undefined;
  const waiting = deferred<void>();
  if (boundary === 'wait' || boundary === 'retry') {
    unlock = await new FileAsyncLock().acquire(path, { signal: new AbortController().signal, timeoutMs: 5_000 });
    const acquire = FileAsyncLock.prototype.acquire;
    vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, file, options) {
      const result = acquire.call(this, file, options);
      if (file === path) waiting.resolve();
      return result;
    });
  } else if (boundary === 'metadata') {
    const rename = files.rename;
    delayedWrite = vi.spyOn(files, 'rename').mockImplementation(async (source, destination) => {
      if (destination === join(store.directory, 'images.json')) vi.advanceTimersByTime(3_000);
      await rename(source, destination);
    });
  } else {
    const open = files.open;
    delayedWrite = vi.spyOn(files, 'open').mockImplementation((...args) => {
      if (dirname(String(args[0])) === join(store.directory, 'attachments') && args[1] !== 'r') {
        vi.advanceTimersByTime(6_000);
      }
      return open(...args);
    });
  }
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    const pending = f.daemon.input.prepareImage({ attachmentId: opened.attachmentId, sourcePath: source.tempPath });
    if (unlock !== undefined) {
      void pending.catch(waiting.reject);
      await waiting.promise;
      await vi.advanceTimersByTimeAsync(boundary === 'retry' ? 30_000 : 6_000);
      await unlock();
      unlock = undefined;
      if (boundary === 'retry') await vi.advanceTimersByTimeAsync(1_000);
    }
    const image = await pending;
    expect(await readFile(image.path)).toEqual(bytes);
    expect((await store.read()).images.map(({ id }) => id)).toEqual([image.id]);
  } finally {
    await unlock?.();
    delayedWrite?.mockRestore();
    vi.useRealTimers();
    restoreLog();
    await logger.close();
    f.temporary.cleanup();
  }
  const logDirectory = join(f.config, 'daemon-logs');
  const entries = await Promise.all((await readdir(logDirectory)).map(async (file) =>
    JSON.parse(await readFile(join(logDirectory, file), 'utf8')) as { level: string; message: string }));
  const messages = entries.filter(({ level, message }) => level === 'info' && message.startsWith('Daemon storage image-attachments'))
    .map(({ message }) => message);
  if (boundary === 'retry') {
    const attempts = expect.arrayContaining([
      expect.stringMatching(/attempt=1 outcome=retry lockWaitMs=30000 writeMs=0$/u),
      expect.stringMatching(/attempt=2 outcome=saved lockWaitMs=0 writeMs=0$/u),
    ]);
    expect(messages).toHaveLength(2);
    expect(messages).toEqual(attempts);
    expect([...messages].reverse()).toEqual(attempts);
  } else {
    const times = boundary === 'wait' ? 'lockWaitMs=6000 writeMs=0' : 'lockWaitMs=0 writeMs=6000';
    expect(messages).toEqual([expect.stringContaining(`attempt=1 outcome=saved ${times}`)]);
  }
  expect(messages.every((message) => !message.includes(privateMarker))).toBe(true);
}, 10_000);

it.each([
  { boundary: 'reservation', existing: false, index: 5 },
  { boundary: 'body', existing: false, index: 5 },
  { boundary: 'body', existing: true, index: 6 },
  { boundary: 'metadata', existing: false, index: 5 },
  ...(process.platform === 'win32' ? [] : [
    { boundary: 'metadata directory sync', existing: false, index: 5 },
  ] as const),
] as const)('recovers from a $boundary timeout for image $index (existing image: $existing)', async ({ boundary, existing, index }) => {
  const f = await fixture();
  const owner = await f.open();
  const store = new ConversationImageStore(f.root, id);
  await mkdir(store.directory, { recursive: true, mode: 0o700 });
  await store.save({ images: [], lastIndex: 4 }, (write) => write());
  const previous = existing
    ? await f.daemon.input.prepareImage({ attachmentId: owner.attachmentId, sourcePath: f.source.tempPath })
    : undefined;
  const before = await store.read();
  const bytes = Buffer.concat([png, Buffer.from('new image bytes')]);
  const source = await f.temporary.saveImage(bytes, 'image/png');
  const loggedRetry = deferred<void>();
  const log = vi.fn(async (message: string) => {
    if (/\battempt=1 outcome=retry\b/u.test(message)) loggedRetry.resolve();
  });
  const restoreLog = installDaemonErrorLog(log, log);
  const injected = vi.fn();
  const published = vi.fn<(metadata: typeof before) => void>();
  const renames = vi.spyOn(files, 'rename');
  const attachments = join(store.directory, 'attachments');
  const open = files.open;
  const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const [path, flags] = args;
    if (boundary === 'body' && dirname(String(path)) === attachments && injected.mock.calls.length === 0) {
      injected((await store.read()).lastIndex);
      vi.advanceTimersByTime(30_000);
    }
    const handle = await open(...args);
    if (path === store.directory && flags === 'r' && boundary === 'metadata directory sync') {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const saved = await store.read();
        if (saved.images.length > before.images.length && injected.mock.calls.length === 0) {
          injected(saved.lastIndex);
          published(saved);
          vi.advanceTimersByTime(30_000);
          throw Object.assign(new Error('Image metadata directory sync failed'), { code: 'EIO' });
        }
        await sync();
      };
    }
    if ((boundary === 'reservation' || boundary === 'metadata') && flags === 'wx'
      && dirname(String(path)) === store.directory && basename(String(path)).startsWith('.takt-private-')) {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        const content = await readFile(String(path), 'utf8');
        if (content.startsWith('{') && injected.mock.calls.length === 0) {
          const candidate = JSON.parse(content) as typeof before;
          if (candidate.lastIndex === index && (candidate.images.length === before.images.length) === (boundary === 'reservation')) {
            injected(candidate.lastIndex);
            vi.advanceTimersByTime(30_000);
          }
        }
        await sync();
      };
    }
    return handle;
  });
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    const pending = f.daemon.input.prepareImage({ attachmentId: owner.attachmentId, sourcePath: source.tempPath });
    await Promise.race([loggedRetry.promise, pending]);
    await vi.advanceTimersByTimeAsync(1_000);
    const image = await pending;
    expect(injected).toHaveBeenCalledExactlyOnceWith(index);
    expect(image).toMatchObject({ placeholder: `[Image #${index}]`, path: store.path(`image-${index}.png`) });
    const saved = await store.read();
    expect(saved).toMatchObject({ lastIndex: index, images: [...before.images,
      { id: image.id, placeholder: image.placeholder, fileName: `image-${index}.png` }] });
    if (boundary === 'metadata directory sync') {
      expect(published).toHaveBeenCalledExactlyOnceWith(saved);
      expect(renames.mock.calls.filter(([, destination]) => destination === join(store.directory, 'images.json'))).toHaveLength(2);
    }
    expect((await readdir(attachments)).sort()).toEqual(previous === undefined ? ['image-5.png'] : ['image-5.png', 'image-6.png']);
    expect(await readFile(image.path)).toEqual(bytes);
    if (previous !== undefined) expect(await readFile(previous.path)).toEqual(png);
    expect(log.mock.calls.flat()).toEqual(expect.arrayContaining([
      expect.stringMatching(/\battempt=1 outcome=retry lockWaitMs=0 writeMs=30000$/u),
      expect.stringMatching(/\battempt=2 outcome=saved lockWaitMs=0 writeMs=\d+$/u),
    ]));
  } finally {
    vi.useRealTimers();
    opened.mockRestore();
    renames.mockRestore();
    restoreLog();
    f.temporary.cleanup();
  }
}, 10_000);

it.skipIf(process.platform === 'win32').each(['succeeds', 'fails'] as const)('retains the published image when the last metadata sync %s after its deadline', async (outcome) => {
  const f = await fixture();
  const owner = await f.open();
  const store = new ConversationImageStore(f.root, id);
  const retries = [deferred<void>(), deferred<void>()];
  const log = async (message: string) => {
    const attempt = /image-attachments attempt=([12]) outcome=retry/u.exec(message);
    if (attempt !== null) retries[Number(attempt[1]) - 1]!.resolve();
  };
  const restoreLog = installDaemonErrorLog(log, log);
  const failure = Object.assign(new Error('Image metadata directory sync failed'), { code: 'EIO' });
  const synchronized = vi.fn();
  const renames = vi.spyOn(files, 'rename');
  const open = files.open;
  const opened = vi.spyOn(files, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === store.directory && args[1] === 'r') {
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        if ((await store.read()).images.length > 0) {
          synchronized();
          const lastAttempt = synchronized.mock.calls.length === 3;
          if (lastAttempt) vi.advanceTimersByTime(30_000);
          if (!lastAttempt || outcome === 'fails') throw failure;
        }
        await sync();
      };
    }
    return handle;
  });
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  try {
    const pending = f.daemon.input.prepareImage({ attachmentId: owner.attachmentId, sourcePath: f.source.tempPath });
    void pending.catch(() => undefined);
    await Promise.race([retries[0]!.promise, pending]);
    await vi.advanceTimersByTimeAsync(1_000);
    await Promise.race([retries[1]!.promise, pending]);
    await vi.advanceTimersByTimeAsync(3_000);
    const result = outcome === 'succeeds' ? await pending : undefined;
    if (outcome === 'fails') await expect(pending).rejects.toBe(failure);
    expect(synchronized).toHaveBeenCalledTimes(3);
    expect(renames.mock.calls.filter(([, destination]) => destination === join(store.directory, 'images.json'))).toHaveLength(2);
    const metadata = await store.read();
    expect(metadata).toMatchObject({ lastIndex: 1, images: [
      { id: expect.any(String), owner: owner.attachmentId, placeholder: '[Image #1]', fileName: 'image-1.png' },
    ] });
    if (result !== undefined) expect(result).toEqual({
      id: metadata.images[0]!.id, placeholder: '[Image #1]', path: store.path('image-1.png'),
    });
    expect(await readdir(join(store.directory, 'attachments'))).toEqual(['image-1.png']);
    expect(await readFile(store.path('image-1.png'))).toEqual(png);
  } finally {
    vi.useRealTimers();
    opened.mockRestore();
    renames.mockRestore();
    restoreLog();
    f.temporary.cleanup();
  }
}, 10_000);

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
  expect(f.call).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(loadTemplate('parts/noninteractive_child_cli', 'en').trim()),
    expect.objectContaining({ sessionId: 'existing-director-session', imageAttachments: [image] }));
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

async function transferFixture(kind: 'repository' | 'workspace' = 'repository') {
  const config = getGlobalConfigDir();
  await writeFile(join(config, 'config.yaml'), 'provider: mock\nlanguage: en\n');
  const repositoryDirectory = join(config, 'image-transfer-repository');
  await mkdir(repositoryDirectory, { mode: 0o700 });
  await registerProject({ globalConfigDirectory: config, projectDirectory: repositoryDirectory, command: 'manager', managerUsed: true });
  const target = kind === 'repository' ? { kind: 'repository' as const, repositoryDirectory }
    : { kind: 'workspace' as const, workspaceId: (await createWorkspace({ globalConfigDirectory: config,
      name: 'image-transfer', repositoryDirectories: [repositoryDirectory] })).id };
  const managerId = conversationId(target);
  const store = new ConversationStateStore(config);
  const events = new FileEventStore(config);
  const conversations = new DaemonConversations(store, new DaemonRouting(config), new DaemonNotifications(config), async () => {},
    (error) => { throw error; }, events);
  await conversations.ensure(assignment);
  await conversations.ensure(target);
  transferCleanups.push(() => conversations.close());
  const sourceRoot = await managerImageDirectory(assignment, config);
  const targetRoot = await managerImageDirectory(target, config);
  const images = new ManagerImageAttachments(events);
  const sourceOwner = randomUUID();
  const prepare = async (root: string, conversation: string, owner: string, data: Buffer) => {
    const staging = createSessionImageAttachmentStore(root);
    try {
      const source = await staging.saveImage(data, 'image/png');
      return await images.prepare(root, conversation, owner, source.tempPath);
    } finally { staging.cleanup(); }
  };
  let sequence = 0;
  const saved: AcceptedEvent[] = [];
  const persist = async (input: EventInput): Promise<Admission> => {
    const event: AcceptedEvent = { ...input, operationId: randomUUID(), acceptedSequence: ++sequence,
      lane: input.event.kind === 'human_command' ? 'human' : 'other' };
    const result = await events.accept(event);
    if (result.kind !== 'stored') throw new Error('Expected a new event');
    saved.push(event);
    return { kind: 'accepted', eventId: event.eventId, operationId: event.operationId, acceptedSequence: event.acceptedSequence };
  };
  const settle = async (event: AcceptedEvent) => {
    const turn = { conversationId: event.conversationId, operationId: event.operationId, generation: 1 };
    await events.markStarted(event.eventId, turn);
    const result = { ...turn, event, outcome: { kind: 'completed' as const, result: { kind: 'reply' as const, message: 'done' } } };
    await events.saveResult(event.eventId, result);
    await events.markSettled(event.eventId, result);
  };
  const receive = async (refs: readonly { id: string; placeholder: string }[]) => {
    await persist({ eventId: randomUUID(), requestId: randomUUID(), conversationId: id, source: 'tui',
      occurredAt: new Date().toISOString(), event: { kind: 'human_command', speaker: actor, command: {
        kind: 'message', text: refs.map((image) => image.placeholder).join(' '), imageAttachmentIds: refs.map((image) => image.id),
      } } });
    await settle(saved.at(-1)!);
  };
  const ingress = { accept: vi.fn(persist) };
  const requests = createDaemonStateRequests({ conversations, ingress, connectedPorts: () => [] });
  const relay = (imageAttachmentIds?: string[], text = 'Inspect [Image #1]', signal = new AbortController().signal) => {
    const request = { kind: 'accept_director_message' as const, eventId: randomUUID(), requestId: randomUUID(),
      conversationId: managerId, occurredAt: new Date().toISOString(), origin: 'director' as const, text,
      repositoryDirectory, ...(imageAttachmentIds === undefined ? {} : { imageAttachmentIds }) };
    return requests.handle({ conversationId: id, operationId: randomUUID(), generation: 1 }, request, signal);
  };
  const consume = async (supportsNativeImageInput: boolean) => {
    const call = vi.fn<ProviderAgent['call']>().mockResolvedValue({ persona: 'manager', status: 'done', content: '',
      timestamp: new Date(), structuredOutput: { message: 'Reviewed', summary: null } });
    const executor = createManagerTurnExecutor(targetRoot, { ctx: { providerType: 'mock', lang: 'en', model: undefined,
      provider: makeProvider({ supportsNativeImageInput, setup: () => ({ call }) }) }, strategy: { systemPrompt: 'Manager' } });
    daemon = await conversationDaemon(config, { async resolve(selected) {
      return { provider: 'mock', model: null, language: 'en', contextKey: 'transfer-images',
        executor: selected.kind === 'daemon' ? { async execute() {
          return { message: '', summary: null, sessionId: undefined, assignment: undefined };
        } } : executor };
    }, async close() {} });
    await daemon.settled();
    return call;
  };
  return { config, repositoryDirectory, managerId, targetRoot, sourceRoot, images, events, saved, ingress, requests, relay, receive, consume,
    prepareSource: (data = png) => prepare(sourceRoot, id, sourceOwner, data),
    prepareTarget: (data: Buffer) => prepare(targetRoot, managerId, randomUUID(), data),
    metadata: () => new ConversationImageStore(targetRoot, managerId).read() };
}

it.each([
  { kind: 'repository', boundary: 'source', elapsed: 0 },
  { kind: 'repository', boundary: 'source', elapsed: 6000 },
  { kind: 'repository', boundary: 'target', elapsed: 0 },
  { kind: 'repository', boundary: 'target', elapsed: 6000 },
  { kind: 'workspace', boundary: 'source', elapsed: 0 },
  { kind: 'workspace', boundary: 'source', elapsed: 6000 },
  { kind: 'workspace', boundary: 'target', elapsed: 0 },
  { kind: 'workspace', boundary: 'target', elapsed: 6000 },
] as const)('returns accepted after $elapsed ms inside the $boundary image lock for a $kind manager', async ({ kind, boundary, elapsed }) => {
  const f = await transferFixture(kind);
  const first = await f.prepareSource();
  const secondBytes = Buffer.concat([png, Buffer.from('second image')]);
  const second = await f.prepareSource(secondBytes);
  await f.receive([first, second]);
  const entered = deferred<void>();
  const resume = deferred<void>();
  if (boundary === 'source') {
    const hasReference = FileEventStore.prototype.hasImageReference;
    vi.spyOn(FileEventStore.prototype, 'hasImageReference').mockImplementation(async function (this: FileEventStore, conversation, imageId, activeOnly) {
      if (conversation === id && imageId === first.id) {
        entered.resolve();
        await resume.promise;
      }
      return hasReference.call(this, conversation, imageId, activeOnly);
    });
  } else {
    const write = privateFiles.writeNewPrivateFile;
    const firstCopy = new ConversationImageStore(f.targetRoot, f.managerId).path('image-1.png');
    vi.spyOn(privateFiles, 'writeNewPrivateFile').mockImplementation(async (path, bytes) => {
      if (path === firstCopy) {
        entered.resolve();
        await resume.promise;
      }
      return write(path, bytes);
    });
  }
  const info = vi.fn(async (_message: string) => {});
  const restoreLog = installDaemonErrorLog(info, info);
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  const pending = f.relay([first.id, second.id], 'Inspect both images')
    .then((reply) => ({ reply }), (error: unknown) => ({ error }));
  try {
    await entered.promise;
    await vi.advanceTimersByTimeAsync(elapsed);
    resume.resolve();
    const result = await pending;
    const metadata = await f.metadata();
    expect(metadata.images).toHaveLength(2);
    const refs = await resolveManagerImages(f.targetRoot, f.managerId, metadata.images.map((image) => image.id));
    expect(await readFile(refs[0]!.path)).toEqual(png);
    expect(await readFile(refs[1]!.path)).toEqual(secondBytes);
    const saved = f.saved.at(-1)!;
    expect(saved.event).toMatchObject({ kind: 'director_message', text: 'Inspect both images',
      imageAttachmentIds: refs.map((image) => image.id) });
    expect(await f.events.readTurns(f.managerId)).toMatchObject([{ operationId: saved.operationId, pending: true }]);
    expect(result).toMatchObject({ reply: { kind: 'event_accepted', admission: { kind: 'accepted',
      eventId: saved.eventId, operationId: saved.operationId, acceptedSequence: saved.acceptedSequence } } });
    const messages = info.mock.calls.flatMap(([message]) => message.startsWith('Daemon storage image-attachments') ? [message] : []);
    expect(messages).toEqual(boundary === 'target' && elapsed > 0
      ? [`Daemon storage image-attachments attempt=1 outcome=saved lockWaitMs=0 writeMs=${elapsed}`] : []);
  } finally {
    resume.resolve();
    await pending;
    vi.useRealTimers();
    restoreLog();
  }
});

it.each(['source', 'target'] as const)('rejects before admission when acquisition of the %s image lock expires', async (boundary) => {
  const f = await transferFixture();
  const first = await f.prepareSource();
  const second = await f.prepareSource();
  await f.receive([first, second]);
  const sourceStore = new ConversationImageStore(f.sourceRoot, id);
  const targetStore = new ConversationImageStore(f.targetRoot, f.managerId);
  const heldStore = boundary === 'source' ? sourceStore : targetStore;
  const heldPath = join(heldStore.directory, '.lock');
  const entered = deferred<void>();
  const release = deferred<void>();
  const waiting = deferred<void>();
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const holder = heldStore.exclusiveWithAcquisitionTimeout(async () => {
    entered.resolve();
    await release.promise;
  });
  let pending: Promise<unknown> | undefined;
  try {
    await entered.promise;
    const owner = await readFile(heldPath);
    const acquire = FileAsyncLock.prototype.acquire;
    vi.spyOn(FileAsyncLock.prototype, 'acquire').mockImplementation(function (this: FileAsyncLock, path, options) {
      const acquiring = acquire.call(this, path, options);
      if (path === heldPath) waiting.resolve();
      return acquiring;
    });
    pending = f.relay([first.id, second.id], 'Inspect both images')
      .then((reply) => ({ reply }), (error: unknown) => ({ error }));
    await waiting.promise;
    await vi.advanceTimersByTimeAsync(94_000);
    expect(await pending).toHaveProperty('error', expect.objectContaining({ name: 'TimeoutError', message: 'I/O deadline exceeded' }));
    expect(f.ingress.accept).not.toHaveBeenCalled();
    expect(f.saved).toHaveLength(1);
    expect(await f.events.readTurns(f.managerId)).toEqual([]);
    expect((await f.metadata()).images).toEqual([]);
    await expect(readFile(targetStore.path('image-1.png'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(heldPath)).toEqual(owner);
    expect(await readFile(first.path)).toEqual(png);
    expect(await readFile(second.path)).toEqual(png);
  } finally {
    release.resolve();
    await holder;
    await pending;
    vi.useRealTimers();
  }
  expect(await sourceStore.exclusiveWithAcquisitionTimeout(async () => true)).toBe(true);
  expect(await targetStore.exclusiveWithAcquisitionTimeout(async () => true)).toBe(true);
});

it('passes selected image IDs from the director turn action into real daemon admission', async () => {
  const f = await transferFixture();
  const source = await f.prepareSource();
  await f.receive([source]);
  let actions!: DirectorStateActions;
  const runtimeSpy = vi.spyOn(directorRuntime, 'createDaemonConversationRuntime').mockImplementationOnce((_config, stateActions) => {
    actions = stateActions;
    return { async resolve() { throw new Error('Provider is outside this boundary test'); }, async close() {} };
  });
  const serviceSpy = vi.spyOn(conversationService, 'createConversationTurnService').mockReturnValueOnce({ async execute() {
    expect(await actions.tellManager(f.managerId, 'Inspect', 'director', f.repositoryDirectory, [source.id])).toMatchObject({ kind: 'accepted' });
    return { kind: 'completed', result: { kind: 'reply', message: 'Relayed' } };
  } });
  const business = await createTurnBusiness(f.config, assignment);
  const event = f.saved[0]!;
  const turn = { conversationId: id, operationId: event.operationId, generation: 1 };
  try {
    await business.execute({ event, turn, state: (await new ConversationStateStore(f.config).read(id))!.state }, {
      signal: new AbortController().signal, progress() {},
      request: (request, signal) => f.requests.handle(turn, request, signal ?? new AbortController().signal),
    });
  } finally {
    serviceSpy.mockRestore(); runtimeSpy.mockRestore();
    await business.close();
  }
  const copied = (await f.metadata()).images;
  expect(copied).toHaveLength(1);
  expect(f.saved.at(-1)!.event).toMatchObject({ kind: 'director_message', imageAttachmentIds: [copied[0]!.id] });
});

it.each([
  { kind: 'repository' as const, native: true }, { kind: 'repository' as const, native: false },
  { kind: 'workspace' as const, native: true }, { kind: 'workspace' as const, native: false },
])('copies only selected director images without overwriting $kind manager images (native=$native)', async ({ kind, native }) => {
  const f = await transferFixture(kind);
  const existingBytes = Buffer.concat([png, Buffer.from('existing manager image')]);
  const existing = await f.prepareTarget(existingBytes);
  const selected = await f.prepareSource();
  const unselected = await f.prepareSource(Buffer.concat([png, Buffer.from('unselected director image')]));
  await f.receive([selected, unselected]);
  expect(existing.placeholder).toBe(selected.placeholder);

  expect(await f.relay([selected.id])).toMatchObject({ kind: 'event_accepted', admission: { kind: 'accepted' } });

  const metadata = await f.metadata();
  expect(metadata.images).toHaveLength(2);
  expect(metadata.images.find((image) => image.id === existing.id)).toMatchObject({ placeholder: existing.placeholder });
  expect(await readFile(existing.path)).toEqual(existingBytes);
  const copied = metadata.images.filter((image) => image.id !== existing.id);
  expect(copied).toHaveLength(1);
  const refs = await resolveManagerImages(f.targetRoot, f.managerId, copied.map((image) => image.id));
  const copy = refs[0]!;
  expect(copy.path).not.toBe(selected.path);
  expect(copy.placeholder).not.toBe(existing.placeholder);
  expect(await readFile(copy.path)).toEqual(png);
  expect(f.saved.at(-1)!.event).toMatchObject({ kind: 'director_message', text: 'Inspect ' + copy.placeholder,
    imageAttachmentIds: [copy.id] });
  const call = await f.consume(native);
  expect(call).toHaveBeenCalledOnce();
  const [prompt, options] = call.mock.calls[0]!;
  if (native) {
    expect(options.imageAttachments).toEqual(refs);
    expect(prompt).toContain('Inspect ' + copy.placeholder);
  } else {
    expect(options.imageAttachments ?? []).toEqual([]);
    expect(prompt).toContain(copy.path);
    expect(prompt).not.toContain(selected.path);
  }
  expect(await readFile(copy.path)).toEqual(png);
});

it.each(['unknown', 'draft', 'other conversation', 'removed file', 'cleaned image', 'mixed valid and invalid'] as const)(
  'rejects the whole director message for an unavailable image: %s', async (condition) => {
    const f = await transferFixture();
    const valid = await f.prepareSource();
    await f.receive([valid]);
    let rejectedId: string = randomUUID();
    if (condition === 'draft') rejectedId = (await f.prepareSource()).id;
    if (condition === 'other conversation') rejectedId = (await f.prepareTarget(png)).id;
    if (condition === 'removed file') { await unlink(valid.path); rejectedId = valid.id; }
    if (condition === 'cleaned image') {
      await f.images.cleanup(f.sourceRoot, id, () => []);
      await expect(readFile(valid.path)).rejects.toMatchObject({ code: 'ENOENT' });
      rejectedId = valid.id;
    }
    const before = await f.metadata();
    const count = f.saved.length;
    const ids = condition === 'mixed valid and invalid' ? [valid.id, rejectedId] : [rejectedId];

    const result = await f.relay(ids).then((reply) => ({ reply }), (error: unknown) => ({ error }));

    expect('error' in result || result.reply.kind === 'error'
      || result.reply.kind === 'event_accepted' && result.reply.admission.kind === 'rejected').toBe(true);
    expect(f.saved).toHaveLength(count);
    expect(f.ingress.accept).not.toHaveBeenCalled();
    expect((await f.events.readTurns(f.managerId))).toEqual([]);
    expect(await f.metadata()).toEqual(before);
  },
);

it.each([true, false])('delivers explicit image IDs without message placeholders (native=%s)', async (native) => {
  const f = await transferFixture();
  const source = await f.prepareSource();
  await f.receive([source]);

  expect(await f.relay([source.id], 'Inspect the attached image')).toMatchObject({ kind: 'event_accepted', admission: { kind: 'accepted' } });

  const metadata = await f.metadata();
  expect(metadata.images).toHaveLength(1);
  const refs = await resolveManagerImages(f.targetRoot, f.managerId, metadata.images.map((image) => image.id));
  expect(await readFile(refs[0]!.path)).toEqual(png);
  expect(f.saved.at(-1)!.event).toMatchObject({ text: 'Inspect the attached image', imageAttachmentIds: [refs[0]!.id] });
  expect(refs[0]!.path).not.toBe(source.path);
  const call = await f.consume(native);
  expect(call).toHaveBeenCalledOnce();
  const [prompt, options] = call.mock.calls[0]!;
  expect(prompt).toContain('Inspect the attached image');
  if (native) {
    expect(options.imageAttachments).toEqual(refs);
    expect(await readFile(options.imageAttachments![0]!.path)).toEqual(png);
  } else {
    expect(options.imageAttachments ?? []).toEqual([]);
    expect(prompt).toContain(refs[0]!.path);
    expect(prompt).not.toContain(source.path);
  }
});

it('preserves both image references when destination numbering overlaps source numbering', async () => {
  const f = await transferFixture();
  const existing = await f.prepareTarget(Buffer.concat([png, Buffer.from('existing')]));
  const first = await f.prepareSource();
  const secondBytes = Buffer.concat([png, Buffer.from('second')]);
  const second = await f.prepareSource(secondBytes);
  await f.receive([first, second]);

  expect(await f.relay([first.id, second.id], 'First [Image #1], second [Image #2]'))
    .toMatchObject({ kind: 'event_accepted', admission: { kind: 'accepted' } });

  const metadata = await f.metadata();
  expect(metadata.images).toHaveLength(3);
  const refs = await resolveManagerImages(f.targetRoot, f.managerId, metadata.images.filter((image) => image.id !== existing.id).map((image) => image.id));
  const firstCopy = (await Promise.all(refs.map(async (image) => ({ image, bytes: await readFile(image.path) })))).find(({ bytes }) => bytes.equals(png))!.image;
  const secondCopy = refs.find((image) => image.id !== firstCopy.id)!;
  expect(await readFile(secondCopy.path)).toEqual(secondBytes);
  expect(f.saved.at(-1)!.event).toMatchObject({ text: `First ${firstCopy.placeholder}, second ${secondCopy.placeholder}` });
});

it('rejects a transfer whose copy would collide with an unselected image reference and removes only the copy', async () => {
  const f = await transferFixture();
  const existingBytes = Buffer.concat([png, Buffer.from('existing')]);
  const existing = await f.prepareTarget(existingBytes);
  const first = await f.prepareSource();
  const secondBytes = Buffer.concat([png, Buffer.from('second')]);
  const second = await f.prepareSource(secondBytes);
  await f.receive([first, second]);
  const before = await f.metadata();
  const savedCount = f.saved.length;
  const attachments = join(new ConversationImageStore(f.targetRoot, f.managerId).directory, 'attachments');
  const filesBefore = await readdir(attachments);
  expect(existing.placeholder).toBe('[Image #1]');
  expect(first.placeholder).toBe('[Image #1]');
  expect(second.placeholder).toBe('[Image #2]');

  await expect(f.relay([first.id], 'First [Image #1], second [Image #2]')).rejects.toThrow();

  expect(f.ingress.accept).not.toHaveBeenCalled();
  expect(f.saved).toHaveLength(savedCount);
  expect(await f.events.readTurns(f.managerId)).toEqual([]);
  const metadata = await f.metadata();
  expect(metadata.images).toEqual(before.images);
  expect(metadata.lastIndex).toBe(2);
  expect(metadata.deleting ?? []).toEqual([]);
  expect((await readdir(attachments)).sort()).toEqual(filesBefore.sort());
  expect(await readFile(existing.path)).toEqual(existingBytes);
  expect(await readFile(first.path)).toEqual(png);
  expect(await readFile(second.path)).toEqual(secondBytes);
});

it('preserves an unselected image reference that does not collide with the copy', async () => {
  const f = await transferFixture();
  const existing = await f.prepareTarget(Buffer.concat([png, Buffer.from('existing')]));
  const first = await f.prepareSource();
  const second = await f.prepareSource();
  const third = await f.prepareSource();
  await f.receive([first, second, third]);

  expect(await f.relay([first.id], 'First [Image #1], third [Image #3]'))
    .toMatchObject({ kind: 'event_accepted', admission: { kind: 'accepted' } });

  const metadata = await f.metadata();
  expect(metadata.images).toHaveLength(2);
  const copy = metadata.images.find((image) => image.id !== existing.id)!;
  expect(copy.placeholder).toBe('[Image #2]');
  expect(f.saved.at(-1)!.event).toMatchObject({ text: 'First [Image #2], third [Image #3]', imageAttachmentIds: [copy.id] });
});

it.each(['rejected', 'storage exception'] as const)('removes only new copies when director message admission fails: %s', async (failure) => {
  const f = await transferFixture();
  const existing = await f.prepareTarget(Buffer.concat([png, Buffer.from('keep existing')]));
  const source = await f.prepareSource();
  await f.receive([source]);
  const before = await f.metadata();
  const attachments = join(new ConversationImageStore(f.targetRoot, f.managerId).directory, 'attachments');
  const filesBefore = await readdir(attachments);
  const publishedCopies: Buffer[] = [];
  f.ingress.accept.mockImplementationOnce(async () => {
    const refs = await resolveManagerImages(f.targetRoot, f.managerId,
      (await f.metadata()).images.filter((image) => image.id !== existing.id).map((image) => image.id));
    for (const image of refs) publishedCopies.push(await readFile(image.path));
    if (failure === 'storage exception') throw new Error('Failed to save event');
    return { kind: 'rejected', reason: 'storage' };
  });

  const result = await f.relay([source.id]).then((reply) => ({ reply }), (error: unknown) => ({ error }));

  expect('error' in result || result.reply.kind === 'error'
    || result.reply.kind === 'event_accepted' && result.reply.admission.kind === 'rejected').toBe(true);
  expect(f.ingress.accept).toHaveBeenCalledOnce();
  expect(publishedCopies).toEqual([png]);
  expect((await f.metadata()).images).toEqual(before.images);
  expect((await readdir(attachments)).sort()).toEqual(filesBefore.sort());
  expect(await readFile(existing.path)).toEqual(Buffer.concat([png, Buffer.from('keep existing')]));
  expect(await readFile(source.path)).toEqual(png);
  expect(await f.events.readTurns(f.managerId)).toEqual([]);
});

it.each([true, false])('keeps image-free director messages unchanged even when director images are available (native=%s)', async (native) => {
  const f = await transferFixture();
  const source = await f.prepareSource();
  await f.receive([source]);

  expect(await f.relay(undefined, 'Inspect the attached image')).toMatchObject({ kind: 'event_accepted', admission: { kind: 'accepted' } });

  expect(f.saved.at(-1)!.event).toEqual({ kind: 'director_message', directorConversationId: id, text: 'Inspect the attached image',
    origin: 'director', repositoryDirectory: f.repositoryDirectory });
  expect((await f.metadata()).images).toEqual([]);
  const call = await f.consume(native);
  expect(call).toHaveBeenCalledOnce();
  expect(call.mock.calls[0]![1].imageAttachments ?? []).toEqual([]);
  expect(call.mock.calls[0]![0]).toContain('Inspect the attached image');
  expect(call.mock.calls[0]![0]).not.toContain(source.path);
  expect(call.mock.calls[0]![0]).not.toContain(join(f.targetRoot, '.takt', 'manager-images'));
});

it('retains a queued manager copy after director cleanup and releases it after consumption', async () => {
  const f = await transferFixture();
  const source = await f.prepareSource();
  await f.receive([source]);
  expect(await f.relay([source.id])).toMatchObject({ kind: 'event_accepted', admission: { kind: 'accepted' } });
  const copied = (await f.metadata()).images;
  expect(copied).toHaveLength(1);
  const [copy] = await resolveManagerImages(f.targetRoot, f.managerId, copied.map((image) => image.id));

  await f.images.cleanup(f.sourceRoot, id, () => []);
  await expect(readFile(source.path)).rejects.toMatchObject({ code: 'ENOENT' });
  await f.images.cleanup(f.targetRoot, f.managerId, () => []);
  expect(await readFile(copy!.path)).toEqual(png);
  const pending = await f.events.restore();
  const queued = [];
  for await (const record of pending.pending) queued.push(record);
  expect(queued).toHaveLength(1);
  expect(queued[0]!.state).toBe('queued');
  expect(queued[0]!.event.event).toMatchObject({ imageAttachmentIds: [copy!.id] });

  const call = await f.consume(true);
  expect(call).toHaveBeenCalledOnce();
  expect(call.mock.calls[0]![1].imageAttachments).toEqual([copy]);
  expect(await readFile(copy!.path)).toEqual(png);
  await f.images.cleanup(f.targetRoot, f.managerId, () => []);
  await expect(readFile(copy!.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect((await f.metadata()).images).toEqual([]);
});

it.each(['copy failure', 'cancellation'] as const)('rolls back partial copies on %s without touching existing images', async (failure) => {
  const f = await transferFixture();
  const existing = await f.prepareTarget(Buffer.concat([png, Buffer.from('existing')]));
  const first = await f.prepareSource();
  const second = await f.prepareSource(Buffer.concat([png, Buffer.from('second')]));
  await f.receive([first, second]);
  const controller = new AbortController();
  const write = privateFiles.writeNewPrivateFile;
  let targetWrites = 0;
  vi.spyOn(privateFiles, 'writeNewPrivateFile').mockImplementation(async (path, bytes) => {
    if (path.startsWith(f.targetRoot + sep)) {
      targetWrites++;
      if (targetWrites === 2 && failure === 'copy failure') throw new Error('Copy failed');
      await write(path, bytes);
      if (targetWrites === 1 && failure === 'cancellation') controller.abort();
    } else await write(path, bytes);
  });

  await expect(f.relay([first.id, second.id], 'Inspect both images', controller.signal)).rejects.toThrow();

  expect(targetWrites).toBe(failure === 'copy failure' ? 2 : 1);
  expect(f.ingress.accept).not.toHaveBeenCalled();
  expect((await f.metadata()).images.map((image) => image.id)).toEqual([existing.id]);
  const store = new ConversationImageStore(f.targetRoot, f.managerId);
  expect(await readdir(join(store.directory, 'attachments'))).toEqual(['image-1.png']);
  expect(await readFile(existing.path)).toEqual(Buffer.concat([png, Buffer.from('existing')]));
  expect(await readFile(first.path)).toEqual(png);
  expect(await readFile(second.path)).toEqual(Buffer.concat([png, Buffer.from('second')]));
  expect(await f.events.readTurns(f.managerId)).toEqual([]);
});

it('protects source and target images while admission is pending and keeps the queued copy afterward', async () => {
  const f = await transferFixture();
  const source = await f.prepareSource();
  await f.receive([source]);
  const entered = deferred<void>();
  const publish = deferred<void>();
  const persist = f.ingress.accept.getMockImplementation()!;
  f.ingress.accept.mockImplementationOnce(async (event) => {
    entered.resolve();
    await publish.promise;
    return persist(event);
  });
  const pending = f.relay([source.id]);
  await entered.promise;
  const metadata = await f.metadata();
  const [copy] = await resolveManagerImages(f.targetRoot, f.managerId, metadata.images.map((image) => image.id));
  let cleaned = false;
  const cleanup = Promise.all([
    f.images.cleanup(f.sourceRoot, id, () => []),
    f.images.cleanup(f.targetRoot, f.managerId, () => []),
  ]).then(() => { cleaned = true; });
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(cleaned).toBe(false);
    expect(await readFile(source.path)).toEqual(png);
    expect(await readFile(copy!.path)).toEqual(png);
  } finally { publish.resolve(); }
  expect(await pending).toMatchObject({ kind: 'event_accepted', admission: { kind: 'accepted' } });
  await cleanup;
  await expect(readFile(source.path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(copy!.path)).toEqual(png);
  expect((await f.metadata()).images.map((image) => image.id)).toEqual([copy!.id]);
});

it('keeps a durably accepted copy when the admission response fails', async () => {
  const f = await transferFixture();
  const source = await f.prepareSource();
  await f.receive([source]);
  const persist = f.ingress.accept.getMockImplementation()!;
  f.ingress.accept.mockImplementationOnce(async (event) => {
    await persist(event);
    throw new Error('Admission response failed');
  });

  await expect(f.relay([source.id])).rejects.toThrow();

  const metadata = await f.metadata();
  expect(metadata.images).toHaveLength(1);
  await f.images.cleanup(f.sourceRoot, id, () => []);
  await f.images.cleanup(f.targetRoot, f.managerId, () => []);
  const call = await f.consume(true);
  expect(call).toHaveBeenCalledOnce();
  const refs = await resolveManagerImages(f.targetRoot, f.managerId, metadata.images.map((image) => image.id));
  expect(call.mock.calls[0]![1].imageAttachments).toEqual(refs);
  expect(await readFile(refs[0]!.path)).toEqual(png);
});
