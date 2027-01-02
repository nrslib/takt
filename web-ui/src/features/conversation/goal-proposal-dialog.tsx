import { useLayoutEffect, useRef, type RefObject } from 'react';
import { t } from '../../../public/i18n.js';
import { useDialogBackdropDismiss } from '../../shared/modal-dialog.js';
import type { useComposer } from './use-composer.js';

export function GoalProposalDialog({ proposal, composerInput }: {
  proposal: NonNullable<ReturnType<typeof useComposer>['proposal']>;
  composerInput: RefObject<HTMLTextAreaElement | null>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const comment = useRef<HTMLTextAreaElement>(null);
  const { open, canOpen, onCancel } = proposal;
  useDialogBackdropDismiss(dialog, onCancel);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (element === null) return;
    if (open && !element.open) {
      element.showModal();
      comment.current?.focus();
    } else if (!open && element.open) {
      element.close();
      if (!canOpen) composerInput.current?.focus();
    }
  }, [open, canOpen, composerInput]);

  return <dialog className="goal-proposal-dialog" ref={dialog} aria-labelledby="goal-proposal-title"
    onCancel={(event) => {
      event.preventDefault();
      onCancel();
    }}
    onKeyDown={(event) => { if (event.key === 'Escape') event.stopPropagation(); }}>
    <h2 id="goal-proposal-title">{t('director.proposal.open')}</h2>
    <form onSubmit={(event) => {
      event.preventDefault();
      proposal.onSend();
    }}>
      <fieldset className="goal-proposal-mode">
        <legend>{t('director.proposal.mode')}</legend>
        {(['single', 'batch'] as const).map((mode) => <label key={mode}>
          <input type="radio" name="goal-proposal-mode" value={mode} checked={proposal.mode === mode} onChange={() => proposal.onMode(mode)} />
          {t(`director.proposal.select.${mode}`)}
        </label>)}
      </fieldset>
      <label htmlFor="goal-proposal-comment">{t('director.proposal.comment')} <span className="small" aria-hidden="true">{t('director.proposal.optional')}</span></label>
      <textarea id="goal-proposal-comment" ref={comment} rows={4} value={proposal.comment}
        onChange={(event) => proposal.onComment(event.currentTarget.value)} />
      {proposal.status !== '' && <p className="small" role="status">{proposal.status}</p>}
      {proposal.pendingProposal !== undefined && <>
        <p className="small">{t(`director.proposal.operation.${proposal.pendingProposal.mode}`)}</p>
        <p className="small proposal-request-comment">
          {t('director.proposal.pendingComment')}{'\n'}{proposal.pendingProposal.comment ?? t('director.proposal.noComment')}
        </p>
      </>}
      {(proposal.onRecheck !== undefined || proposal.onRetry !== undefined || proposal.onRelease !== undefined) && <div className="scope">
        {proposal.onRecheck !== undefined && <button type="button" onClick={proposal.onRecheck}>{t('director.proposal.recheck')}</button>}
        {proposal.onRetry !== undefined && <button type="button" onClick={proposal.onRetry}>{t('director.proposal.retry')}</button>}
        {proposal.onRelease !== undefined && <button type="button" onClick={proposal.onRelease}>{t('director.proposal.release')}</button>}
      </div>}
      <div className="scope proposal-dialog-actions">
        <button type="button" onClick={onCancel}>{t(proposal.canEdit ? 'director.proposal.cancel' : 'director.proposal.close')}</button>
        <button type="submit" className="primary" disabled={!proposal.canSend}>{t('director.proposal.submit')}</button>
      </div>
    </form>
  </dialog>;
}
