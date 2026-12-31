const shutdown = new AbortController();
const pendingPublications = new Set<Promise<unknown>>();

export async function runSummaryPublication<T>(signal: AbortSignal, action: (active: AbortSignal) => Promise<T>): Promise<T> {
  const active = AbortSignal.any([signal, shutdown.signal]);
  active.throwIfAborted();
  const publication = action(active);
  pendingPublications.add(publication);
  try {
    return await publication;
  } finally {
    pendingPublications.delete(publication);
  }
}

export async function stopSummaryPublications(): Promise<void> {
  shutdown.abort();
  await Promise.allSettled(pendingPublications);
}
