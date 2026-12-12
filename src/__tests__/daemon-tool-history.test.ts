import { beforeEach, expect, it, vi } from 'vitest';
import { ConversationStateStore } from '../infra/daemon/conversationStateStore.js';
import type { readAppendedPrivateFile } from '../infra/daemon/privateFile.js';
import { conversationId } from '../infra/conversations/identity.js';
import { deferred } from './helpers/controlledDaemon.js';

const files = vi.hoisted(() => ({ read: vi.fn<typeof readAppendedPrivateFile>() }));
vi.mock('../infra/daemon/privateFile.js', async (original) => ({
  ...await original<typeof import('../infra/daemon/privateFile.js')>(), readAppendedPrivateFile: files.read,
}));
const id = conversationId({ kind: 'repository', repositoryDirectory: '/repo' });
const entry = (key: string, generation = 1) => ({ key, toolId: key, tool: 'Read', input: { path: 'saved.ts' }, output: '', result: key,
  status: 'success', association: 'matched', context: { callId: 'call', operationId: 'operation', generation } });
const line = (key: string, generation = 1) => Buffer.from(JSON.stringify({ kind: 'completed', entry: entry(key, generation) }) + '\n');
function chunk(content: Buffer, offset: number, reset: boolean) {
  return { content, reset, position: { dev: 1n, ino: 2n, offset } };
}
beforeEach(() => { files.read.mockReset(); });

it('retains parsed turns across empty reads and groups appended entries without duplicates', async () => {
  const store = new ConversationStateStore('/config');
  store.retainHistory(id);
  const first = line('first');
  const appended = Buffer.concat([line('first'), line('second'), line('other-generation', 2)]);
  const initial = chunk(first, first.length, true);
  files.read.mockResolvedValueOnce(initial).mockResolvedValueOnce(chunk(Buffer.alloc(0), first.length, false))
    .mockResolvedValueOnce(chunk(appended, first.length + appended.length, false));
  const expected = [{ operationId: 'operation', generation: 1, finished: true, history: { entries: [entry('first')] } }];
  expect(await store.readToolHistories(id)).toEqual(expected);
  expect(await store.readToolHistories(id)).toEqual(expected);
  expect(await store.readToolHistories(id)).toEqual([
    { ...expected[0], history: { entries: [entry('first'), entry('second')] } },
    { operationId: 'operation', generation: 2, finished: true, history: { entries: [entry('other-generation', 2)] } },
  ]);
  expect(files.read.mock.calls[1]![1]).toEqual(initial.position);
  expect(files.read.mock.calls[2]![1]).toEqual(initial.position);
});

it('shares a pending read while isolating each caller from the retained history', async () => {
  const store = new ConversationStateStore('/config');
  store.retainHistory(id);
  const reading = deferred<Awaited<ReturnType<typeof readAppendedPrivateFile>>>();
  files.read.mockReturnValueOnce(reading.promise);
  const callers = [store.readToolHistories(id), store.readToolHistories(id), store.readToolHistories(id)];
  expect(files.read).toHaveBeenCalledOnce();
  const content = line('first');
  reading.resolve(chunk(content, content.length, true));
  const [first, second, third] = await Promise.all(callers);
  first![0]!.history.entries[0]!.input.path = 'changed.ts';
  first![0]!.history.entries.length = 0;
  expect(second).toEqual(third);
  expect(second![0]!.history.entries).toEqual([entry('first')]);
  files.read.mockResolvedValueOnce(chunk(Buffer.alloc(0), content.length, false));
  expect(await store.readToolHistories(id)).toEqual(second);
});

it('keeps the previous position after a failed read and incorporates the retry once', async () => {
  const store = new ConversationStateStore('/config');
  store.retainHistory(id);
  const first = line('first');
  const second = line('second');
  const initial = chunk(first, first.length, true);
  const failure = new Error('read failed');
  files.read.mockResolvedValueOnce(initial).mockRejectedValueOnce(failure)
    .mockResolvedValueOnce(chunk(second, first.length + second.length, false));
  await store.readToolHistories(id);
  await expect(store.readToolHistories(id)).rejects.toBe(failure);
  expect((await store.readToolHistories(id))[0]!.history.entries).toEqual([entry('first'), entry('second')]);
  expect(files.read.mock.calls[2]![1]).toEqual(initial.position);
});

it('forgets a missing file and starts recreated history without its old entries or position', async () => {
  const store = new ConversationStateStore('/config');
  store.retainHistory(id);
  const histories = Reflect.get(store, 'toolHistories') as Map<string, unknown>;
  const retained = histories.get(id);
  const first = line('first');
  const replacement = line('replacement');
  files.read.mockResolvedValueOnce(chunk(first, first.length, true)).mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(chunk(replacement, replacement.length, true));
  await store.readToolHistories(id);
  expect(await store.readToolHistories(id)).toEqual([]);
  expect(histories.get(id)).toBe(retained);
  expect((await store.readToolHistories(id))[0]!.history.entries).toEqual([entry('replacement')]);
  expect(files.read.mock.calls[2]![1]).toBeUndefined();
});

it('shares retained history until the last owner releases it and restores all history on reopening', async () => {
  const store = new ConversationStateStore('/config');
  const retained = Reflect.get(store, 'toolHistories') as Map<string, { state: unknown; reading: unknown }>;
  const first = store.retainHistory(id);
  const second = store.retainHistory(id);
  const content = line('saved');
  files.read.mockResolvedValueOnce(chunk(content, content.length, true))
    .mockResolvedValueOnce(chunk(Buffer.alloc(0), content.length, false));
  const expected = await store.readToolHistories(id);
  const previous = retained.get(id)!;
  first(); first();
  expect(await store.readToolHistories(id)).toEqual(expected);
  expect(files.read.mock.calls[1]![1]).toEqual({ dev: 1n, ino: 2n, offset: content.length });
  second();
  expect(retained.size).toBe(0);
  expect(previous.state).toBeUndefined();
  expect(previous.reading).toBeUndefined();

  files.read.mockResolvedValueOnce(chunk(content, content.length, true));
  expect(await store.readToolHistories(id)).toEqual(expected);
  expect(files.read.mock.calls[2]![1]).toBeUndefined();
  expect(retained.size).toBe(0);
  const reopened = store.retainHistory(id);
  files.read.mockResolvedValueOnce(chunk(content, content.length, true))
    .mockResolvedValueOnce(chunk(Buffer.alloc(0), content.length, false));
  expect(await store.readToolHistories(id)).toEqual(expected);
  expect(await store.readToolHistories(id)).toEqual(expected);
  expect(files.read.mock.calls[3]![1]).toBeUndefined();
  reopened();
  expect(retained.size).toBe(0);
});

it.each(['completed', 'missing', 'failed'] as const)('keeps a reopened history independent of an old %s read and its cleanup', async (outcome) => {
  const store = new ConversationStateStore('/config');
  const histories = Reflect.get(store, 'toolHistories') as Map<string, { state: unknown; reading: unknown }>;
  const releaseOld = store.retainHistory(id);
  const oldRead = deferred<Awaited<ReturnType<typeof readAppendedPrivateFile>>>();
  const newRead = deferred<Awaited<ReturnType<typeof readAppendedPrivateFile>>>();
  files.read.mockReturnValueOnce(oldRead.promise).mockReturnValueOnce(newRead.promise);
  const old = store.readToolHistories(id);
  const oldResult = outcome === 'failed' ? expect(old).rejects.toThrow('old read failed') : expect(old).resolves.toBeDefined();
  const previous = histories.get(id)!;
  releaseOld();
  expect(histories.size).toBe(0);
  const releaseNew = store.retainHistory(id);
  const current = store.readToolHistories(id);
  const content = line('current');
  if (outcome === 'failed') oldRead.reject(new Error('old read failed'));
  else oldRead.resolve(outcome === 'missing' ? undefined : chunk(line('old'), line('old').length, true));
  await oldResult;
  expect(previous.state).toBeUndefined();
  releaseOld();
  const shared = store.readToolHistories(id);
  expect(files.read).toHaveBeenCalledTimes(2);
  newRead.resolve(chunk(content, content.length, true));
  expect(await current).toEqual(await shared);
  expect((await shared)[0]!.history.entries).toEqual([entry('current')]);
  files.read.mockResolvedValueOnce(chunk(Buffer.alloc(0), content.length, false));
  expect(await store.readToolHistories(id)).toEqual(await current);
  expect(files.read.mock.calls[2]![1]).toEqual({ dev: 1n, ino: 2n, offset: content.length });
  releaseNew();
  expect(histories.size).toBe(0);
});
