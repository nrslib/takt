import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { basename, dirname, join } from 'node:path';
import { ProposalDeliveries } from '../infra/daemon/proposalDeliveries.js';
import { readEntirePrivateFile, writePrivateFile } from '../infra/daemon/privateFile.js';

vi.mock('../infra/daemon/privateFile.js', () => ({
  readEntirePrivateFile: vi.fn(), writePrivateFile: vi.fn(),
}));
vi.mock('../infra/daemon/lock.js', () => ({
  FileAsyncLock: class {
    async exclusive<T>(_path: string, operation: () => Promise<T>): Promise<T> { return operation(); }
  },
}));

beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => vi.useRealTimers());

it.each([undefined, 1_700_000_030_000])('retries only a rejected fragment after its deadline: %s', async (retryAt) => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  let contents: Buffer | undefined;
  vi.mocked(readEntirePrivateFile).mockImplementation(async () => contents);
  vi.mocked(writePrivateFile).mockImplementation(async (_path, raw) => { contents = Buffer.from(raw); });
  const store = new ProposalDeliveries('/isolated-config');
  expect((await store.begin('fragment', 'content', 'C0DIR')).state).toBe('started');
  await store.reject('fragment', retryAt === undefined ? {} : { retryAt });
  expect(JSON.parse(contents!.toString())).toMatchObject({ state: 'rejected', target: 'C0DIR', content: 'content', ...(retryAt === undefined ? {} : { retryAt }) });
  const restored = new ProposalDeliveries('/isolated-config');
  if (retryAt !== undefined) {
    expect(await restored.begin('fragment', 'changed', 'C1')).toEqual({ state: 'deferred', retryAt });
    vi.setSystemTime(retryAt);
  }
  const retry = await restored.begin('fragment', 'changed', 'C1');
  expect(retry).toMatchObject({ state: 'started', key: 'fragment', target: 'C0DIR', content: 'content' });
  expect((await new ProposalDeliveries('/isolated-config').begin('fragment', 'changed', 'C1')).state).toBe('uncertain');
  await restored.complete('fragment', 'posted');
  expect((await new ProposalDeliveries('/isolated-config').begin('fragment', 'changed', 'C1')).state).toBe('completed');
});

it('persists a sending record before permitting a Slack post', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  const store = new ProposalDeliveries('/isolated-config');
  expect((await store.begin('event-channel-fragment', 'content', 'C0DIR')).state).toBe('started');
  const [path, raw] = vi.mocked(writePrivateFile).mock.calls[0]!;
  expect(dirname(path)).toBe(join('/isolated-config', 'proposal-deliveries'));
  expect(basename(path)).toMatch(/^[a-f0-9]{64}\.json$/u);
  expect(JSON.parse(String(raw))).toEqual({ key: 'event-channel-fragment', state: 'sending', target: 'C0DIR', content: 'content',
    digest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  vi.mocked(writePrivateFile).mockRejectedValueOnce(new Error('disk unavailable'));
  await expect(store.begin('another-event', 'content', 'C0DIR')).rejects.toThrow('disk unavailable');
});

it('keeps an event delivery target and rendered fragments after a config change', async () => {
  const files = new Map<string, Buffer>();
  vi.mocked(readEntirePrivateFile).mockImplementation(async (path) => files.get(path));
  vi.mocked(writePrivateFile).mockImplementation(async (path, raw) => { files.set(path, Buffer.from(raw)); });
  const store = new ProposalDeliveries('/isolated-config');
  const first = await store.prepareEvent('proposal-event', 'C0DIR', [['日本語の投稿'], ['button fragment']]);
  const restored = await new ProposalDeliveries('/isolated-config').prepareEvent('proposal-event', 'C1', [['Changed language']]);
  expect(restored).toEqual(first);
  expect(writePrivateFile).toHaveBeenCalledOnce();
});

it('distinguishes a confirmed fragment from an uncertain fragment after recreation', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  await new ProposalDeliveries('/isolated-config').begin('event-channel-fragment', 'content', 'C0DIR');
  const raw = String(vi.mocked(writePrivateFile).mock.calls[0]![1]);
  vi.mocked(readEntirePrivateFile).mockResolvedValue(Buffer.from(raw));
  const restored = new ProposalDeliveries('/isolated-config');
  expect((await restored.begin('event-channel-fragment', 'content', 'C0DIR')).state).toBe('uncertain');
  await restored.complete('event-channel-fragment', '1700000000.1');
  const completed = String(vi.mocked(writePrivateFile).mock.calls[1]![1]);
  expect(JSON.parse(completed)).toEqual({ ...JSON.parse(raw), state: 'completed', timestamp: '1700000000.1' });
  vi.mocked(readEntirePrivateFile).mockResolvedValue(Buffer.from(completed));
  expect((await new ProposalDeliveries('/isolated-config').begin('event-channel-fragment', 'content', 'C0DIR')).state).toBe('completed');
  expect(writePrivateFile).toHaveBeenCalledTimes(2);
});

it('does not replay a completed fragment after its language or target changes', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  const store = new ProposalDeliveries('/isolated-config');
  const started = await store.begin('event-channel-fragment', 'original', 'C0DIR');
  expect(started.state).toBe('started');
  if (started.state !== 'started') throw new Error('Expected a new proposal delivery');
  vi.mocked(readEntirePrivateFile).mockResolvedValue(Buffer.from(String(vi.mocked(writePrivateFile).mock.calls[0]![1])));
  await store.complete(started.key, 'posted');
  vi.mocked(readEntirePrivateFile).mockResolvedValue(Buffer.from(String(vi.mocked(writePrivateFile).mock.calls[1]![1])));
  expect((await new ProposalDeliveries('/isolated-config').begin('event-channel-fragment', 'changed', 'C1')).state).toBe('completed');
  expect(writePrivateFile).toHaveBeenCalledTimes(2);
});

it('does not confirm a fragment without its sending record', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  await expect(new ProposalDeliveries('/isolated-config').complete('missing', '1700000000.1'))
    .rejects.toThrow('Proposal delivery was not started');
  expect(writePrivateFile).not.toHaveBeenCalled();
});
