import { useLayoutEffect, useRef, type RefObject } from 'react';
import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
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
    <h2 id="goal-proposal-title">ゴール案を作成</h2>
    <form onSubmit={(event) => {
      event.preventDefault();
      proposal.onSend();
    }}>
      <label htmlFor="goal-proposal-comment">補足コメント <span className="small" aria-hidden="true">（任意）</span></label>
      <textarea id="goal-proposal-comment" ref={comment} rows={4} value={proposal.comment}
        placeholder={proposal.batchAllowed ? '例：おすすめを Issue ごとに1案ずつ' : '例：この会話で相談した内容をゴール案にする'}
        onChange={(event) => proposal.onComment(event.currentTarget.value)} />
      {proposal.status !== '' && <p className="small" role="status">{proposal.status}</p>}
      {proposal.pendingComment !== undefined && <p className="small proposal-request-comment">
        確認する依頼の補足{'\n'}{proposal.pendingComment === '' ? '補足なし' : proposal.pendingComment}
      </p>}
      {(proposal.onRecheck !== undefined || proposal.onRetry !== undefined || proposal.onRelease !== undefined) && <div className="scope">
        {proposal.onRecheck !== undefined && <button type="button" onClick={proposal.onRecheck}>作成依頼の受付を確認</button>}
        {proposal.onRetry !== undefined && <button type="button" onClick={proposal.onRetry}>同じ作成依頼を再試行</button>}
        {proposal.onRelease !== undefined && <button type="button" onClick={proposal.onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
      </div>}
      <div className="scope proposal-dialog-actions">
        <button type="button" onClick={onCancel}>{proposal.canSend ? 'キャンセル' : '閉じる'}</button>
        <button type="submit" className="primary" disabled={!proposal.canSend}>作成を依頼</button>
      </div>
    </form>
  </dialog>;
}
