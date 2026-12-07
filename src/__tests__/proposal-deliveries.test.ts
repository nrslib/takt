import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
  expect(await store.begin('fragment', 'content')).toBe('started');
  await store.reject('fragment', retryAt === undefined ? {} : { retryAt });
  expect(JSON.parse(contents!.toString())).toMatchObject({ state: 'rejected', ...(retryAt === undefined ? {} : { retryAt }) });
  const restored = new ProposalDeliveries('/isolated-config');
  await expect(restored.begin('fragment', 'changed')).rejects.toThrow('Proposal delivery identity reused');
  if (retryAt !== undefined) {
    expect(await restored.begin('fragment', 'content')).toBe('deferred');
    vi.setSystemTime(retryAt);
  }
  expect(await restored.begin('fragment', 'content')).toBe('started');
  expect(await new ProposalDeliveries('/isolated-config').begin('fragment', 'content')).toBe('uncertain');
  await restored.complete('fragment', 'posted');
  expect(await new ProposalDeliveries('/isolated-config').begin('fragment', 'content')).toBe('completed');
});

it('persists a sending record before permitting a Slack post', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  const store = new ProposalDeliveries('/isolated-config');
  expect(await store.begin('event-channel-fragment', 'content')).toBe('started');
  const [path, raw] = vi.mocked(writePrivateFile).mock.calls[0]!;
  expect(path).toMatch(/^\/isolated-config\/proposal-deliveries\/[a-f0-9]{64}\.json$/u);
  expect(JSON.parse(String(raw))).toEqual({ key: 'event-channel-fragment', state: 'sending',
    digest: expect.stringMatching(/^[a-f0-9]{64}$/u) });
  vi.mocked(writePrivateFile).mockRejectedValueOnce(new Error('disk unavailable'));
  await expect(store.begin('another-event', 'content')).rejects.toThrow('disk unavailable');
});

it('distinguishes a confirmed fragment from an uncertain fragment after recreation', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  await new ProposalDeliveries('/isolated-config').begin('event-channel-fragment', 'content');
  const raw = String(vi.mocked(writePrivateFile).mock.calls[0]![1]);
  vi.mocked(readEntirePrivateFile).mockResolvedValue(Buffer.from(raw));
  const restored = new ProposalDeliveries('/isolated-config');
  expect(await restored.begin('event-channel-fragment', 'content')).toBe('uncertain');
  await restored.complete('event-channel-fragment', '1700000000.1');
  const completed = String(vi.mocked(writePrivateFile).mock.calls[1]![1]);
  expect(JSON.parse(completed)).toEqual({ ...JSON.parse(raw), state: 'completed', timestamp: '1700000000.1' });
  vi.mocked(readEntirePrivateFile).mockResolvedValue(Buffer.from(completed));
  expect(await new ProposalDeliveries('/isolated-config').begin('event-channel-fragment', 'content')).toBe('completed');
  expect(writePrivateFile).toHaveBeenCalledTimes(2);
});

it('rejects content changes under an existing delivery identity', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  const store = new ProposalDeliveries('/isolated-config');
  await store.begin('event-channel-fragment', 'original');
  vi.mocked(readEntirePrivateFile).mockResolvedValue(Buffer.from(String(vi.mocked(writePrivateFile).mock.calls[0]![1])));
  await expect(store.begin('event-channel-fragment', 'changed')).rejects.toThrow('Proposal delivery identity reused');
  expect(writePrivateFile).toHaveBeenCalledOnce();
});

it('does not confirm a fragment without its sending record', async () => {
  vi.mocked(readEntirePrivateFile).mockResolvedValue(undefined);
  await expect(new ProposalDeliveries('/isolated-config').complete('missing', '1700000000.1'))
    .rejects.toThrow('Proposal delivery was not started');
  expect(writePrivateFile).not.toHaveBeenCalled();
});
