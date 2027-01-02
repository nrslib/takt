import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { preparePoolForForcedShutdown, stopSummaryCaptures, stopSummaryPublications } = vi.hoisted(() => ({
  preparePoolForForcedShutdown: vi.fn<() => Promise<void>>(),
  stopSummaryCaptures: vi.fn<() => Promise<void>>(),
  stopSummaryPublications: vi.fn<() => Promise<void>>(),
}));

vi.mock('../infra/pr-summary/capture.js', () => ({ stopSummaryCaptures }));
vi.mock('../infra/pr-summary/publication-lifecycle.js', () => ({ stopSummaryPublications }));

vi.mock('../infra/opencode/server-pool.js', () => ({
  prepareSharedServerPoolForForcedShutdown: preparePoolForForcedShutdown,
}));

async function getForceExitAfterOpenCodeCleanup(): Promise<
  typeof import('../features/tasks/execute/forceShutdown.js').forceExitAfterOpenCodeCleanup
> {
  const module = await import('../features/tasks/execute/forceShutdown.js');
  return module.forceExitAfterOpenCodeCleanup;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function expectPromisePending(promise: Promise<unknown>): Promise<void> {
  let settled = false;
  void promise.then(
    () => { settled = true; },
    () => { settled = true; },
  );
  await Promise.resolve();
  expect(settled).toBe(false);
}

describe('forceExitAfterOpenCodeCleanup', () => {
  beforeEach(() => {
    vi.resetModules();
    preparePoolForForcedShutdown.mockReset();
    stopSummaryCaptures.mockReset().mockResolvedValue(undefined);
    stopSummaryPublications.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('waits for OpenCode resource cleanup before exiting with SIGINT status', async () => {
    const events: string[] = [];
    preparePoolForForcedShutdown.mockImplementation(async () => {
      events.push('cleanup');
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number | string | null) => {
      events.push(`exit:${code}`);
      return undefined as never;
    }) as never);

    const forceExitAfterOpenCodeCleanup = await getForceExitAfterOpenCodeCleanup();
    await forceExitAfterOpenCodeCleanup();

    expect(events).toEqual(['cleanup', 'exit:130']);
  });

  it('exits with SIGINT status even when OpenCode cleanup rejects', async () => {
    preparePoolForForcedShutdown.mockRejectedValueOnce(new Error('server stop not confirmed'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);

    const forceExitAfterOpenCodeCleanup = await getForceExitAfterOpenCodeCleanup();
    await forceExitAfterOpenCodeCleanup();

    expect(exit).toHaveBeenCalledWith(130);
  });

  it('waits for capture cleanup even when the server cleanup rejects', async () => {
    const capture = deferred<void>();
    stopSummaryCaptures.mockReturnValue(capture.promise);
    preparePoolForForcedShutdown.mockRejectedValueOnce(new Error('server stop not confirmed'));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const forceExitAfterOpenCodeCleanup = await getForceExitAfterOpenCodeCleanup();

    const request = forceExitAfterOpenCodeCleanup();
    await expectPromisePending(request);
    expect(exit).not.toHaveBeenCalled();

    capture.resolve();
    await request;
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('bounds a forced exit even when OpenCode cleanup never settles', async () => {
    vi.useFakeTimers();
    preparePoolForForcedShutdown.mockReturnValueOnce(new Promise(() => {}));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const forceExitAfterOpenCodeCleanup = await getForceExitAfterOpenCodeCleanup();
    const request = forceExitAfterOpenCodeCleanup();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await request;
    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('continues waiting for capture cleanup after the OpenCode deadline', async () => {
    vi.useFakeTimers();
    const capture = deferred<void>();
    stopSummaryCaptures.mockReturnValue(capture.promise);
    preparePoolForForcedShutdown.mockReturnValueOnce(new Promise(() => {}));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const forceExitAfterOpenCodeCleanup = await getForceExitAfterOpenCodeCleanup();

    const request = forceExitAfterOpenCodeCleanup();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(exit).not.toHaveBeenCalled();

    capture.resolve();
    await request;
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('waits for PR summary publication cleanup after the OpenCode deadline', async () => {
    vi.useFakeTimers();
    const publication = deferred<void>();
    stopSummaryPublications.mockReturnValue(publication.promise);
    preparePoolForForcedShutdown.mockReturnValueOnce(new Promise(() => {}));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const forceExitAfterOpenCodeCleanup = await getForceExitAfterOpenCodeCleanup();

    const request = forceExitAfterOpenCodeCleanup();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(exit).not.toHaveBeenCalled();
    publication.resolve();
    await request;
    expect(exit).toHaveBeenCalledWith(130);
  });

  it('shares duplicate forced exit requests and exits only after cleanup completes', async () => {
    const cleanup = deferred<void>();
    preparePoolForForcedShutdown.mockReturnValueOnce(cleanup.promise);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const forceExitAfterOpenCodeCleanup = await getForceExitAfterOpenCodeCleanup();

    const firstRequest = forceExitAfterOpenCodeCleanup();
    const duplicateRequest = forceExitAfterOpenCodeCleanup();

    expect(preparePoolForForcedShutdown).toHaveBeenCalledOnce();
    expect(exit).not.toHaveBeenCalled();
    await expectPromisePending(firstRequest);
    await expectPromisePending(duplicateRequest);

    cleanup.resolve();
    await Promise.all([firstRequest, duplicateRequest]);

    expect(exit).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(130);
  });
});
