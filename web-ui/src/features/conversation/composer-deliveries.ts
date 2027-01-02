import type { ConversationPage } from '../../../../src/features/web-ui/director-api.js';

export function clearAcceptedDeliveries<T extends { phase: string }>(deliveries: ReadonlyMap<string, T>, keys: readonly (string | null)[],
  latestPage: Pick<ConversationPage, 'messages' | 'runningResponse'>): ReadonlyMap<string, T> {
  let next: Map<string, T> | undefined;
  for (const key of keys) {
    if (key === null) continue;
    const entry = deliveries.get(key);
    const operationId = entry?.phase === 'accepted' && 'operationId' in entry ? entry.operationId : undefined;
    if (typeof operationId !== 'string' || latestPage.runningResponse?.operationId !== operationId
      && !latestPage.messages.some(({ id }) => id === operationId)) continue;
    next ??= new Map(deliveries);
    next.delete(key);
  }
  return next ?? deliveries;
}
