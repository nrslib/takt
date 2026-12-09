import { useEffect, useRef, useState } from 'react';
import type { ConversationPage } from '../../../../src/features/web-ui/director-api.js';
import { DIRECTOR } from '../../shared/director-target.js';
import { sendDirectorCommand } from '../../../public/api.js';

type Delivery = { phase: 'sending' } | { phase: 'accepted'; operationId: string } | { phase: 'failed'; message: string };

export function useComposer(scope: string | null, target: string | null, goal: string | undefined, available: boolean,
  latestPage: ConversationPage | null, onSent: (target: string, scope: string) => void) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [deliveries, setDeliveries] = useState<ReadonlyMap<string, Delivery>>(() => new Map());
  const sending = useRef(new Set<string>());
  const draft = scope === null ? '' : drafts.get(scope) ?? '';
  const delivery = scope === null ? undefined : deliveries.get(scope);
  const observed = delivery?.phase === 'accepted' && (latestPage?.runningResponse?.operationId === delivery.operationId
    || latestPage?.messages.some(({ id }) => id === delivery.operationId));
  useEffect(() => {
    if (!observed || scope === null) return;
    setDeliveries((current) => {
      if (current.get(scope) !== delivery) return current;
      const next = new Map(current);
      next.delete(scope);
      return next;
    });
  }, [observed, scope, delivery]);
  const canSend = available && scope !== null && draft.trim() !== '' && delivery?.phase !== 'sending';

  function onDraft(value: string) {
    if (scope === null) return;
    setDrafts((current) => new Map(current).set(scope, value));
  }

  async function submit() {
    if (!canSend || scope === null || target === null || sending.current.has(scope)) return;
    sending.current.add(scope);
    setDeliveries((current) => new Map(current).set(scope, { phase: 'sending' }));
    try {
      const { operationId } = await sendDirectorCommand({ kind: 'message', target, goal, text: draft.trim() });
      setDrafts((current) => {
        if (current.get(scope) !== draft) return current;
        const next = new Map(current);
        next.delete(scope);
        return next;
      });
      setDeliveries((current) => {
        const next = new Map(current);
        if (target === DIRECTOR) next.delete(scope);
        else next.set(scope, { phase: 'accepted', operationId });
        return next;
      });
      onSent(target, scope);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setDeliveries((current) => new Map(current).set(scope, { phase: 'failed', message }));
    } finally {
      sending.current.delete(scope);
    }
  }

  const status = delivery?.phase === 'sending' ? '送信中'
    : delivery?.phase === 'failed' ? delivery.message : delivery?.phase === 'accepted' && !observed ? '受付済み' : '';
  return { draft, canSend, status, onDraft, onSend: () => void submit() };
}
