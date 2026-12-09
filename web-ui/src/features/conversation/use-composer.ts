import { useRef, useState } from 'react';
import { sendDirectorCommand } from '../../../public/api.js';

type Delivery = { phase: 'sending' } | { phase: 'failed'; message: string };

export function useComposer(scope: string | null, target: string | null, goal: string | undefined, available: boolean,
  onSent: (target: string, scope: string) => void) {
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [deliveries, setDeliveries] = useState<ReadonlyMap<string, Delivery>>(() => new Map());
  const sending = useRef(new Set<string>());
  const draft = scope === null ? '' : drafts.get(scope) ?? '';
  const delivery = scope === null ? undefined : deliveries.get(scope);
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
      await sendDirectorCommand({ kind: 'message', target, goal, text: draft.trim() });
      setDrafts((current) => {
        if (current.get(scope) !== draft) return current;
        const next = new Map(current);
        next.delete(scope);
        return next;
      });
      setDeliveries((current) => {
        const next = new Map(current);
        next.delete(scope);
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

  return { draft, canSend, status: delivery?.phase === 'sending' ? '送信中' : delivery?.message ?? '', onDraft, onSend: () => void submit() };
}
