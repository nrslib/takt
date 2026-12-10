import { useEffect, useRef, useState } from 'react';
import type { ConversationPage, DirectorCommand } from '../../../../src/features/web-ui/director-api.js';
import { DIRECTOR } from '../../shared/director-target.js';
import { acceptanceReference, checkAcceptance, confirmReleaseWithoutReceipt, isDefinitiveRejection, prepareSubmission, sendSavedCommand, UNCONFIRMED_ACCEPTANCE } from '../../shared/acceptance.js';

type MessageCommand = Extract<DirectorCommand, { kind: 'message' }>;
type MessageContext = Pick<MessageCommand, 'goal' | 'proposalReference' | 'preparedNotice'>;
type Attempt = { key: string; target: string; context?: MessageContext; draft: string; label?: string; proposal?: true };
type ComposerCommand = MessageCommand | Extract<DirectorCommand, { kind: 'create-proposal' }>;
type Delivery = { phase: 'sending'; attempt: Attempt } | { phase: 'accepted'; operationId: string } | { phase: 'failed'; message: string }
  | { phase: 'unconfirmed' | 'checking'; attempt: Attempt; command: ComposerCommand };

const CREATE_PROPOSAL = 'director-create-proposal';

function permitsSend(delivery: Delivery | undefined): boolean {
  return delivery === undefined || delivery.phase === 'accepted' || delivery.phase === 'failed';
}

function statusOf(delivery: Delivery | undefined): string {
  switch (delivery?.phase) {
    case 'sending': return '送信中';
    case 'failed': return delivery.message;
    case 'unconfirmed': return UNCONFIRMED_ACCEPTANCE;
    case 'checking': return '送信の受付を確認しています。';
    case 'accepted': return '受付済み';
    default: return '';
  }
}

export function useComposer(scope: string | null, target: string | null, context: MessageContext | undefined, label: string | undefined, available: boolean, operationIds: boolean,
  latestPage: ConversationPage | null, allowMakeProposal: boolean, creationAvailable: boolean, onSent: (target: string, scope: string, proposal?: true) => void) {
  const [conflictScope, setConflictScope] = useState<string>();
  const [drafts, setDrafts] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [deliveries, setDeliveries] = useState<ReadonlyMap<string, Delivery>>(() => new Map());
  const sending = useRef(new Set<string>());
  const draft = scope === null ? '' : drafts.get(scope) ?? '';
  const delivery = scope === null ? undefined : deliveries.get(scope);
  const proposalDelivery = deliveries.get(CREATE_PROPOSAL);
  const canSend = available && scope !== null && draft.trim() !== '' && permitsSend(delivery);
  const canCreate = creationAvailable && allowMakeProposal && permitsSend(proposalDelivery);

  useEffect(() => {
    if (latestPage === null) return;
    const observed = [scope, allowMakeProposal ? CREATE_PROPOSAL : null].filter((key): key is string => key !== null);
    setDeliveries((current) => {
      const completed = observed.filter((key) => {
        const entry = current.get(key);
        return entry?.phase === 'accepted' && (latestPage.runningResponse?.operationId === entry.operationId
          || latestPage.messages.some(({ id }) => id === entry.operationId));
      });
      if (completed.length === 0) return current;
      const next = new Map(current);
      completed.forEach((key) => next.delete(key));
      return next;
    });
  }, [latestPage, scope, allowMakeProposal]);

  function record(key: string, result: Delivery): void {
    setDeliveries((current) => new Map(current).set(key, result));
  }

  function accepted(attempt: Attempt, operationId: string) {
    const { key, target, draft, proposal } = attempt;
    if (proposal !== true) {
      setDrafts((current) => {
        if (current.get(key) !== draft) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    }
    setDeliveries((current) => {
      const next = new Map(current);
      if (target === DIRECTOR && proposal !== true) next.delete(key);
      else next.set(key, { phase: 'accepted', operationId });
      return next;
    });
    onSent(target, key, proposal);
  }

  async function send(attempt: Attempt, retry?: ComposerCommand) {
    const { key, target, context, draft } = attempt;
    if (sending.current.has(key)) return;
    sending.current.add(key);
    record(key, { phase: 'sending', attempt });
    const initialCommand: ComposerCommand = attempt.proposal === true
      ? { kind: 'create-proposal' } : { kind: 'message', target, ...context, text: draft.trim() };
    const command = retry ?? prepareSubmission(initialCommand, operationIds);
    try {
      const { operationId } = await sendSavedCommand(command);
      accepted(attempt, operationId);
    } catch (error) {
      const result: Delivery = isDefinitiveRejection(error, retry !== undefined)
        ? { phase: 'failed', message: error instanceof Error ? error.message : String(error) }
        : { phase: 'unconfirmed', attempt, command };
      record(key, result);
    } finally {
      sending.current.delete(key);
    }
  }

  function recheckAction(entry: Delivery | undefined): (() => void) | undefined {
    if (entry?.phase !== 'unconfirmed') return undefined;
    const { attempt } = entry;
    const reference = acceptanceReference(entry.command);
    if (reference === undefined) return undefined;
    return () => {
      if (sending.current.has(attempt.key)) return;
      sending.current.add(attempt.key);
      record(attempt.key, { ...entry, phase: 'checking' });
      void checkAcceptance(reference).then((receipt) => {
        if (receipt === undefined || receipt.status !== undefined) record(attempt.key, entry);
        else accepted(attempt, receipt.operationId);
      }).catch(() => record(attempt.key, entry)).finally(() => sending.current.delete(attempt.key));
    };
  }

  function retryAction(entry: Delivery | undefined): (() => void) | undefined {
    return operationIds && entry?.phase === 'unconfirmed' && entry.command.clientOperationId !== undefined
      ? () => void send(entry.attempt, entry.command) : undefined;
  }

  function releaseAction(entry: Delivery | undefined): (() => void) | undefined {
    if (entry?.phase !== 'unconfirmed') return undefined;
    const { key } = entry.attempt;
    return () => {
      if (sending.current.has(key) || !confirmReleaseWithoutReceipt()) return;
      setDeliveries((current) => {
        if (current.get(key) !== entry) return current;
        const next = new Map(current);
        next.delete(key);
        return next;
      });
    };
  }

  const pending = [...deliveries].flatMap(([key, entry]) => {
    if ((entry.phase !== 'unconfirmed' && entry.phase !== 'checking') || entry.attempt.proposal === true
      || entry.attempt.target !== target || key === scope) return [];
    return [{
      key, label: entry.attempt.label ?? '添付なしのメッセージ', message: statusOf(entry),
      recheck: recheckAction(entry), retry: retryAction(entry), release: releaseAction(entry),
    }];
  });

  return {
    draft, canSend, pending, draftConflict: scope !== null && conflictScope === scope, status: statusOf(delivery),
    onDraft(value: string) {
      setConflictScope(undefined);
      if (scope !== null) setDrafts((current) => new Map(current).set(scope, value));
    },
    moveDraft(destination: string | null): boolean {
      if (scope === null || destination === null || scope === destination || draft === ''
        || delivery !== undefined && 'attempt' in delivery && delivery.attempt.draft === draft) {
        setConflictScope(undefined);
        return true;
      }
      const saved = drafts.get(destination);
      if (saved && saved !== draft) {
        setConflictScope(scope);
        return false;
      }
      setConflictScope(undefined);
      if (!saved) setDrafts((current) => {
        if (current.get(destination)) return current;
        const next = new Map(current);
        next.delete(scope);
        return next.set(destination, draft);
      });
      return true;
    },
    onSend() {
      if (canSend && scope !== null && target !== null) void send({ key: scope, target, context, label, draft });
    },
    onRecheck: recheckAction(delivery),
    onRetry: retryAction(delivery),
    onRelease: releaseAction(delivery),
    proposal: allowMakeProposal ? {
      canSend: canCreate,
      status: statusOf(proposalDelivery),
      onSend() {
        if (canCreate) void send({ key: CREATE_PROPOSAL, target: DIRECTOR, draft: '', proposal: true });
      },
      onRecheck: recheckAction(proposalDelivery),
      onRetry: retryAction(proposalDelivery),
      onRelease: releaseAction(proposalDelivery),
    } : undefined,
  };
}
