import { CLEAR_COMMAND } from '../../../../src/shared/conversations/commands.js';
import { useEffect, useRef, useState } from 'react';
import { MAX_INLINE_IMAGE_BYTES } from '../../../../src/shared/types/image-attachments.js';
import { DIRECTOR_IMAGE_COUNT_LIMIT } from '../../../../src/shared/types/director-command-limits.js';
import { parseGoalProposalRequest } from '../../../../src/shared/conversations/goal-proposal-command.js';
import { UNSUPPORTED_GOAL_PROPOSAL_REQUEST } from '../../../../src/shared/conversations/goal-proposal-error.js';
import type { ConversationPage, DirectorCommand } from '../../../../src/features/web-ui/director-api.js';
import { DIRECTOR } from '../../shared/director-target.js';
import { t } from '../../../public/i18n.js';
import { acceptanceReference, checkAcceptance, confirmReleaseWithoutReceipt, isDefinitiveRejection, prepareSubmission, sendSavedCommand, UNCONFIRMED_ACCEPTANCE } from '../../shared/acceptance.js';
import { clearAcceptedDeliveries } from './composer-deliveries.js';

type MessageCommand = Extract<DirectorCommand, { kind: 'message' }>;
type MessageContext = Pick<MessageCommand, 'goal' | 'proposalReference' | 'preparedNotice'>;
type ContextAvailability = 'available' | 'unavailable' | 'stale-proposal';
type DraftImage = { id: string; file: File };
type Draft = { text: string; images: readonly DraftImage[] };
type ProposalCommand = Extract<DirectorCommand, { kind: 'create-proposal' }>;
type ProposalMode = ProposalCommand['mode'];
type Attempt = { key: string; target: string; context?: MessageContext; draft: Draft; label?: string }
  & ({ proposal?: never } | { proposal: true; mode: ProposalMode });
type ComposerCommand = MessageCommand | ProposalCommand;
type ProposalRejection = { code?: typeof UNSUPPORTED_GOAL_PROPOSAL_REQUEST };
type Delivery = { phase: 'sending'; attempt: Attempt } | { phase: 'accepted'; operationId: string }
  | ({ phase: 'failed'; message: string } & ProposalRejection)
  | ({ phase: 'unconfirmed' | 'checking'; attempt: Attempt; command: ComposerCommand } & ProposalRejection);

type ProposalDraft = { open: boolean; comment: string; mode?: ProposalMode };
const EMPTY_PROPOSAL_DRAFT: ProposalDraft = { open: false, comment: '' };
const EMPTY_DRAFT: Draft = { text: '', images: [] };
const SUPPORTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

function hasDraft(draft: Draft): boolean {
  return draft.text !== '' || draft.images.length !== 0;
}

function sameDraft(left: Draft, right: Draft): boolean {
  return left.text === right.text && left.images.length === right.images.length
    && left.images.every((image, index) => image === right.images[index]);
}

function permitsSend(delivery: Delivery | undefined): boolean {
  return delivery === undefined || delivery.phase === 'accepted' || delivery.phase === 'failed';
}

function statusOf(delivery: Delivery | undefined, proposal = false): string {
  if ((delivery?.phase === 'failed' || delivery?.phase === 'unconfirmed') && delivery.code === UNSUPPORTED_GOAL_PROPOSAL_REQUEST) {
    return t('director.proposal.unsupported');
  }
  if (proposal && delivery !== undefined && delivery.phase !== 'failed') return t(`director.proposal.${delivery.phase}`);
  switch (delivery?.phase) {
    case 'sending': return '送信中';
    case 'failed': return delivery.message;
    case 'unconfirmed': return UNCONFIRMED_ACCEPTANCE;
    case 'checking': return '送信の受付を確認しています。';
    case 'accepted': return '受付済み';
    default: return '';
  }
}

export function useComposer(scope: string | null, target: string | null, context: MessageContext | undefined, label: string | undefined,
  contextAvailability: ContextAvailability, operationIds: boolean, latestPage: ConversationPage | null,
  allowMakeProposal: boolean, conversationAvailable: boolean, onSent: (target: string, scope: string, proposal?: true) => void) {
  const [draftConflict, setDraftConflict] = useState<{ scope: string; reason: 'destination' | 'pending-image' }>();
  const [proposalDrafts, setProposalDrafts] = useState<ReadonlyMap<string, ProposalDraft>>(() => new Map());
  const [drafts, setDrafts] = useState<ReadonlyMap<string, Draft>>(() => new Map());
  const [imageError, setImageError] = useState<{ scope: string; message: string }>();
  const [deliveries, setDeliveries] = useState<ReadonlyMap<string, Delivery>>(() => new Map());
  const sending = useRef(new Set<string>());
  const draft = scope === null ? EMPTY_DRAFT : drafts.get(scope) ?? EMPTY_DRAFT;
  const delivery = scope === null ? undefined : deliveries.get(scope);
  const clearKey = JSON.stringify(['clear-context', target]);
  const clearDelivery = deliveries.get(clearKey);
  const canClear = target !== null && operationIds && latestPage?.conversationModel !== undefined
    && !latestPage.incomplete && !latestPage.running && !latestPage.queuedMessages
    && ![...deliveries.values()].some((entry) => 'attempt' in entry && entry.attempt.target === target);
  const proposalKey = JSON.stringify(['create-proposal', target]);
  const proposalDraft = proposalDrafts.get(target ?? '') ?? EMPTY_PROPOSAL_DRAFT;
  const proposalDelivery = deliveries.get(proposalKey);
  const pendingProposal = (proposalDelivery?.phase === 'unconfirmed' || proposalDelivery?.phase === 'checking')
    && proposalDelivery.command.kind === 'create-proposal' ? proposalDelivery.command : undefined;
  const contextAllowsDraft = contextAvailability === 'available'
    || contextAvailability === 'stale-proposal' && parseGoalProposalRequest(draft.text, 'web')?.mode === 'batch';
  const canCompose = conversationAvailable && contextAllowsDraft && scope !== null && permitsSend(delivery);
  const canSend = permitsSend(clearDelivery) && canCompose && (draft.text.trim() !== '' || draft.images.length !== 0);
  const canOpenProposal = allowMakeProposal && (conversationAvailable || proposalDelivery !== undefined);
  const canCreate = permitsSend(clearDelivery) && conversationAvailable && allowMakeProposal && permitsSend(proposalDelivery);
  const proposalMode = proposalDraft.mode;
  const canSendProposal = canCreate && proposalMode !== undefined
    && (proposalMode === 'batch' || contextAvailability === 'available');
  const pendingDraft = delivery !== undefined && 'attempt' in delivery ? delivery.attempt.draft : undefined;
  const hasPendingImage = pendingDraft !== undefined && draft.images.some((image) => pendingDraft.images.includes(image));
  const conflictMessage = draftConflict?.scope !== scope ? undefined
    : draftConflict.reason === 'destination' ? '切り替え先にも別の下書きがあります。現在の下書きを保持しました。'
      : hasPendingImage ? '送信の受付を確認するまで、送信中の画像を別の下書きに移せません。' : undefined;

  useEffect(() => {
    if (latestPage === null) return;
    setDeliveries((current) => clearAcceptedDeliveries(current, [scope, proposalKey, clearKey], latestPage));
  }, [deliveries, latestPage, proposalKey, clearKey, scope]);

  function record(key: string, result: Delivery): void {
    setDeliveries((current) => new Map(current).set(key, result));
  }

  function accepted(attempt: Attempt, operationId: string) {
    const { key, target, draft, proposal } = attempt;
    if (proposal === true) {
      setProposalDrafts((current) => {
        const saved = current.get(target);
        if (saved?.comment !== draft.text || saved.mode !== attempt.mode) return current;
        const next = new Map(current);
        next.delete(target);
        return next;
      });
    } else if (key !== clearKey) {
      setDrafts((current) => {
        const edited = current.get(key);
        if (edited === undefined) return current;
        const remaining: Draft = { text: edited.text === draft.text ? '' : edited.text,
          images: edited.images.filter((image) => !draft.images.includes(image)) };
        const next = new Map(current);
        if (hasDraft(remaining)) next.set(key, remaining);
        else next.delete(key);
        return next;
      });
    }
    setDeliveries((current) => {
      const next = new Map(current);
      if (target === DIRECTOR || key === clearKey) next.delete(key);
      else next.set(key, { phase: 'accepted', operationId });
      return next;
    });
    onSent(target, key === clearKey && scope !== null ? scope : key, proposal);
  }

  async function send(attempt: Attempt, retry?: ComposerCommand) {
    const { key, target, context, draft } = attempt;
    if (sending.current.has(key)) return;
    sending.current.add(key);
    record(key, { phase: 'sending', attempt });
    const initialCommand: ComposerCommand = attempt.proposal === true
      ? { kind: 'create-proposal', mode: attempt.mode, ...(target === DIRECTOR ? {} : { target }),
        ...(attempt.mode === 'single' ? { goal: context?.goal, proposalReference: context?.proposalReference } : {}),
        ...(draft.text.trim() === '' ? {} : { comment: draft.text.trim() }) }
      : { kind: 'message', target, ...context, text: draft.text.trim() };
    const command = retry ?? prepareSubmission(initialCommand, operationIds);
    try {
      const { operationId } = await sendSavedCommand(command, draft.images.map(({ file }) => file));
      accepted(attempt, operationId);
    } catch (error) {
      const rejection: ProposalRejection = error instanceof Error && 'code' in error && error.code === UNSUPPORTED_GOAL_PROPOSAL_REQUEST
        ? { code: UNSUPPORTED_GOAL_PROPOSAL_REQUEST } : {};
      const result: Delivery = isDefinitiveRejection(error, retry !== undefined)
        ? { phase: 'failed', message: error instanceof Error ? error.message : String(error), ...rejection }
        : { phase: 'unconfirmed', attempt, command, ...rejection };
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
    if (!operationIds || entry?.phase !== 'unconfirmed' || entry.command.clientOperationId === undefined) return undefined;
    if (entry.attempt.key === clearKey) return undefined;
    if (entry.command.kind === 'message' && entry.attempt.target !== DIRECTOR) {
      const { proposalReference, text } = entry.command;
      if (proposalReference !== undefined && parseGoalProposalRequest(text, 'web')?.mode !== 'batch'
        && !latestPage?.proposals.some(({ proposalId, revision }) =>
          proposalId === proposalReference.proposalId && revision === proposalReference.revision)) return undefined;
    }
    return () => void send(entry.attempt, entry.command);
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

  function updateDraft(change: (current: Draft) => Draft) {
    if (scope === null) return;
    setDraftConflict(undefined);
    setDrafts((current) => new Map(current).set(scope, change(current.get(scope) ?? EMPTY_DRAFT)));
  }

  function updateProposalDraft(change: ProposalDraft) {
    if (target !== null) setProposalDrafts((current) => new Map(current).set(target, change));
  }

  return {
    draft: draft.text, images: draft.images, canSend, canCompose, pending, draftConflict: conflictMessage, status: statusOf(delivery),
    imageError: imageError?.scope === scope ? imageError.message : undefined,
    onDraft(text: string) {
      updateDraft((current) => ({ ...current, text }));
    },
    onAppendDraft(text: string) {
      updateDraft((current) => ({ ...current, text: current.text + text }));
    },
    onImages(files: readonly File[]) {
      if (scope === null) return;
      const supported = files.every(({ type, size }) => SUPPORTED_IMAGE_TYPES.has(type) && size > 0);
      const imageCount = draft.images.length + files.length;
      const imageBytes = [...draft.images.map(({ file }) => file), ...files].reduce((sum, file) => sum + file.size, 0);
      const message = !supported ? 'PNG、JPEG、GIF、WebPの画像を貼り付けてください。'
        : imageCount > DIRECTOR_IMAGE_COUNT_LIMIT ? `添付する画像は${DIRECTOR_IMAGE_COUNT_LIMIT}枚以内にしてください。`
          : imageBytes > MAX_INLINE_IMAGE_BYTES ? '添付する画像は合計10 MiB以内にしてください。' : undefined;
      if (message !== undefined) {
        setImageError({ scope, message });
        return;
      }
      setImageError(undefined);
      const additions = files.map((file) => ({ id: crypto.randomUUID(), file }));
      updateDraft((current) => ({ ...current, images: [...current.images, ...additions] }));
    },
    removeImage(id: string) {
      setImageError(undefined);
      updateDraft((current) => ({ ...current, images: current.images.filter((image) => image.id !== id) }));
    },
    moveDraft(destination: string | null): boolean {
      if (scope === null || destination === null || scope === destination || !hasDraft(draft)
        || pendingDraft !== undefined && sameDraft(pendingDraft, draft)) {
        setDraftConflict(undefined);
        return true;
      }
      if (hasPendingImage) {
        setDraftConflict({ scope, reason: 'pending-image' });
        return false;
      }
      const saved = drafts.get(destination) ?? EMPTY_DRAFT;
      if (hasDraft(saved) && !sameDraft(saved, draft)) {
        setDraftConflict({ scope, reason: 'destination' });
        return false;
      }
      setDraftConflict(undefined);
      if (!hasDraft(saved)) setDrafts((current) => {
        if (hasDraft(current.get(destination) ?? EMPTY_DRAFT)) return current;
        const next = new Map(current);
        next.delete(scope);
        return next.set(destination, draft);
      });
      return true;
    },
    canClear,
    clearStatus: clearDelivery?.phase === 'failed' ? clearDelivery.message
      : clearDelivery?.phase === 'sending' ? t('conversation.clearing') : undefined,
    onClear(heading: string) {
      if (!canClear || target === null || sending.current.has(clearKey)) return;
      if (!window.confirm(t('conversation.confirmClear', { heading }))) return;
      void send({ key: clearKey, target, label: t('conversation.clear'), draft: { text: CLEAR_COMMAND, images: [] } });
    },
    onSend() {
      if (canSend && scope !== null && target !== null) void send({ key: scope, target, context, label, draft });
    },
    onRecheck: recheckAction(delivery),
    onRetry: retryAction(delivery),
    onRelease: releaseAction(delivery),
    proposal: allowMakeProposal ? {
      ...proposalDraft,
      canOpen: canOpenProposal,
      canSend: canSendProposal,
      canEdit: canCreate,
      status: statusOf(proposalDelivery, true),
      pendingProposal,
      onOpen() {
        if (canOpenProposal) updateProposalDraft({ ...proposalDraft, open: true });
      },
      onCancel() { updateProposalDraft({ ...proposalDraft, open: false }); },
      onMode(mode: ProposalMode) { updateProposalDraft({ ...proposalDraft, mode }); },
      onComment(comment: string) { updateProposalDraft({ ...proposalDraft, comment }); },
      onSend() {
        if (canSendProposal && proposalDraft.open && target !== null) {
          void send({ key: proposalKey, target, context, draft: { text: proposalDraft.comment, images: [] }, proposal: true, mode: proposalMode });
        }
      },
      onRecheck: recheckAction(proposalDelivery),
      onRetry: retryAction(proposalDelivery),
      onRelease: releaseAction(proposalDelivery),
    } : undefined,
  };
}
