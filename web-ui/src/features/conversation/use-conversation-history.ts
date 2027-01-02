import { useLayoutEffect, useRef, useState } from 'react';
import type { ConversationPage, HistoryCursor, HistoryEntry } from '../../../../src/features/web-ui/director-api.js';
import { getDirectorState } from '../../../public/api.js';

type LoadedHistory = { messages: readonly HistoryEntry[]; next: HistoryCursor | null };
type HistorySlot = { clearedThrough: number; history?: LoadedHistory };
type HistoryRequest = { target: string; controller: AbortController };
const EMPTY_MESSAGES: readonly HistoryEntry[] = [];

function mergeMessages(pages: readonly (readonly HistoryEntry[])[]): readonly HistoryEntry[] {
  const unique = new Map<string, HistoryEntry>();
  for (const messages of pages) for (const message of messages) unique.set(`${message.id}:${message.role}`, message);
  return [...unique.values()].sort((a, b) => a.sequence - b.sequence || Number(a.role === 'assistant') - Number(b.role === 'assistant'));
}

function overlaps(previous: readonly HistoryEntry[], latest: readonly HistoryEntry[]): boolean {
  const keys = new Set(latest.map(({ id, role }) => `${id}:${role}`));
  return previous.some(({ id, role }) => keys.has(`${id}:${role}`));
}

export function useConversationHistory(target: string | null, latest: ConversationPage | null, available: boolean, refresh: () => void) {
  const [loaded, setLoaded] = useState<ReadonlyMap<string, HistorySlot>>(() => new Map());
  const [loading, setLoading] = useState<HistoryRequest>();
  const [preparing, setPreparing] = useState<{ target: string; latest: ConversationPage | null }>();
  const [failedTarget, setFailedTarget] = useState<string>();
  const request = useRef<HistoryRequest | undefined>(undefined);
  const slot = target === null ? undefined : loaded.get(target);
  const currentBoundary = latest?.clearedThrough ?? 0;
  const savedBoundary = slot?.clearedThrough ?? 0;
  const clearedThrough = Math.max(currentBoundary, savedBoundary);
  const cleared = currentBoundary > savedBoundary;
  const complete = latest !== null && !latest.incomplete && latest.historyStatus === undefined && currentBoundary === clearedThrough;
  const observedMessages = latest?.messages.filter(({ sequence }) => sequence >= clearedThrough) ?? EMPTY_MESSAGES;
  const gap = complete && !cleared && slot?.history !== undefined && slot.history.messages.length > 0
    && !overlaps(slot.history.messages, observedMessages);
  const reset = cleared;
  const previous = reset ? undefined : slot?.history;
  const next = previous === undefined ? latest?.next : previous.next;
  const latestMessages = gap || currentBoundary < clearedThrough ? EMPTY_MESSAGES
    : !complete && previous !== undefined ? EMPTY_MESSAGES : observedMessages;
  const messages = previous === undefined ? latestMessages : mergeMessages([previous.messages, latestMessages]);
  const waiting = preparing?.target === target && preparing.latest === latest;
  const canFetch = available && complete && !reset && next != null && !waiting;

  useLayoutEffect(() => () => {
    if (request.current?.target !== target) return;
    request.current.controller.abort();
    request.current = undefined;
  }, [target]);

  function remember(owner: string, update: (current: HistorySlot | undefined) => HistorySlot): void {
    setLoaded((current) => {
      const previous = current.get(owner);
      const history = update(previous);
      if (previous !== undefined && history.clearedThrough < previous.clearedThrough) return current;
      const updated = new Map(current);
      updated.delete(owner);
      updated.set(owner, history);
      if (updated.size > 2) updated.delete(updated.keys().next().value!);
      return updated;
    });
  }

  useLayoutEffect(() => {
    if (target === null) return;
    if (reset) {
      resetHistory(target, clearedThrough);
    } else if (previous !== undefined && messages.length !== previous.messages.length) {
      remember(target, (current) => {
        const history = current?.history ?? previous;
        return { clearedThrough, history: { ...history, messages: mergeMessages([history.messages, latestMessages]) } };
      });
    }
  }, [target, reset, clearedThrough, previous, latestMessages, messages]);

  function resetHistory(owner: string, boundary: number): void {
    if (request.current?.target === owner) {
      request.current.controller.abort();
      request.current = undefined;
    }
    remember(owner, () => ({ clearedThrough: boundary }));
    setFailedTarget((current) => current === owner ? undefined : current);
  }

  function loadOlder(): void {
    if (target === null || next == null || !canFetch || request.current !== undefined) return;
    const pending = { target, controller: new AbortController() };
    request.current = pending;
    if (previous === undefined) remember(target, (current) => ({ clearedThrough, history: current?.history ?? { messages, next } }));
    setFailedTarget(undefined);
    setLoading(pending);
    void getDirectorState(target, next, pending.controller.signal).then(({ conversation }) => {
      if (request.current !== pending) return;
      const replyBoundary = conversation?.clearedThrough ?? 0;
      if (replyBoundary > clearedThrough) {
        remember(target, () => ({ clearedThrough: replyBoundary }));
        refresh();
        return;
      }
      if (conversation?.historyStatus === 'preparing') {
        setPreparing({ target, latest });
        return;
      }
      const following = conversation?.next;
      if (conversation === undefined || conversation.incomplete || conversation.historyStatus !== undefined
        || replyBoundary !== clearedThrough || following != null
        && (conversation.messages.length === 0 || following.sequence > next.sequence
          || following.sequence === next.sequence && (!next.reply || following.reply))) throw new Error('Unable to load older messages');
      remember(target, (current) => ({ clearedThrough, history: {
        messages: mergeMessages([conversation.messages.filter(({ sequence }) => sequence >= clearedThrough), current?.history?.messages ?? messages]),
        next: conversation.next,
      } }));
    }).catch(() => {
      if (request.current === pending) setFailedTarget(target);
    }).finally(() => {
      if (request.current === pending) request.current = undefined;
      setLoading((current) => current === pending ? undefined : current);
    });
  }

  const loadingPage = loading?.target === target && !loading.controller.signal.aborted;
  return { messages, clearedThrough, reset, loadOlder, canLoadOlder: canFetch && !loadingPage && failedTarget !== target,
    latestDisconnected: gap, onLatest: () => { if (gap && target !== null) resetHistory(target, clearedThrough); },
    loadingOlder: !reset && (waiting || loadingPage), olderFailed: !reset && failedTarget === target,
    canRetryOlder: canFetch };
}
