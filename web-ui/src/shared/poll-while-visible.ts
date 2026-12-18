export const REFRESH_INTERVAL_MS = 4_000;

export function pollWhileVisible(read: (signal: AbortSignal) => Promise<void>, interval = REFRESH_INTERVAL_MS): () => void {
  let timer: number | undefined;
  let active: AbortController | undefined;

  function cancel() {
    window.clearTimeout(timer);
    active?.abort();
  }

  async function load() {
    cancel();
    if (document.visibilityState === 'hidden') return;
    active = new AbortController();
    const { signal } = active;
    try {
      await read(signal);
    } finally {
      if (!signal.aborted) timer = window.setTimeout(() => void load(), interval);
    }
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') cancel();
    else void load();
  }

  function onShow(event: PageTransitionEvent) {
    if (event.persisted) void load();
  }

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pagehide', cancel);
  window.addEventListener('pageshow', onShow);
  void load();
  return () => {
    cancel();
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pagehide', cancel);
    window.removeEventListener('pageshow', onShow);
  };
}
