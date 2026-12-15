import { Fragment, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { Proposal } from '../../../../src/features/web-ui/director-api.js';
import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
import { MarkdownView } from '../../shared/markdown-view.js';
import { ModalDialog } from '../../shared/modal-dialog.js';
import type { ProposalAction, useProposals } from './use-proposals.js';

type Placement = { kind: 'detail' } | { kind: 'inline'; open: boolean; onToggle: (open: boolean) => void };

export function ProposalPanel({ controls, placement, focus, loading, onFocused, onSelect }: {
  controls: ReturnType<typeof useProposals>;
  placement: Placement;
  focus?: string;
  loading?: boolean;
  onFocused?: () => void;
  onSelect: (id: string) => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const { proposals, proposal, decision, verification, observedVerification, priorDecisions } = controls;
  const activeProposalId = proposal?.proposalId;
  useLayoutEffect(() => {
    if (focus === undefined || focus !== activeProposalId || heading.current === null) return;
    heading.current.focus();
    onFocused?.();
  }, [focus, activeProposalId, onFocused]);

  const title = loading ? '登録案' : `登録案 (${proposals.length})`;
  const content = <>
    {placement.kind === 'inline' && proposals.length > 0 && <div className="proposal-choices" role="group" aria-label="登録案を選択">
      {proposals.map(({ proposalId, title, repository }) => (
        <button type="button" key={proposalId} aria-pressed={proposalId === activeProposalId} onClick={() => onSelect(proposalId)}>
          <span>{title}</span><span className="small">{repository}</span>
        </button>
      ))}
    </div>}
    {proposal !== undefined && decision?.phase !== 'completed' && (
      <ProposalCard proposal={proposal} headingRef={heading} canDecide={controls.canDecide}
        showDecisions={controls.showDecisions} createIssue={controls.createIssue} onIssueChoice={controls.chooseIssue}
        showVerification={controls.showVerification} canVerify={controls.canVerify} onAct={controls.actOnProposal}
        onRecheck={controls.recheck} onRetry={controls.retry} onRelease={controls.release} />
    )}
  </>;

  const panelId = placement.kind === 'detail' ? 'proposal' : 'manager-proposal';
  return <div id={panelId} className={placement.kind === 'detail' ? 'goal-proposals' : undefined}>
    {placement.kind === 'detail'
      ? loading ? <p className="small" role="status">読み込み中</p> : content
      : <details className="proposal-list" open={placement.open} hidden={proposals.length === 0}
        onToggle={(event) => { if (event.target === event.currentTarget) placement.onToggle(event.currentTarget.open); }}>
        <summary>{title}</summary>{content}
      </details>}
    <p id={`${panelId}-status`} className="small" role="status">{decision?.message}</p>
    {(observedVerification || verification !== undefined) && <p className="small" role="status">
      {observedVerification ? 'Quintで検証中' : verification?.message}
    </p>}
    {priorDecisions.map(({ key, title, message, recheck, retry, release }) => (
      <div key={key} className="small scope">
        <p role="status">{title} · {message}</p>
        {recheck && <button type="button" aria-label={`${title}の結果を確認`} onClick={recheck}>結果を確認</button>}
        {retry && <button type="button" aria-label={`${title}の同じ操作を再試行`} onClick={retry}>同じ操作を再試行</button>}
        {release && <button type="button" onClick={release}>{RELEASE_UNCONFIRMED_LABEL}</button>}
      </div>
    ))}
  </div>;
}

function ProposalCard({ proposal, headingRef, canDecide, showDecisions, createIssue, onIssueChoice, showVerification, canVerify, onAct, onRecheck, onRetry, onRelease }: {
  proposal: Proposal;
  headingRef: RefObject<HTMLHeadingElement | null>;
  canDecide: boolean;
  showDecisions: boolean;
  createIssue?: boolean;
  onIssueChoice: (create: boolean) => void;
  showVerification: boolean;
  canVerify: boolean;
  onAct: (action: ProposalAction) => void;
  onRecheck?: () => void;
  onRetry?: () => void;
  onRelease?: () => void;
}) {
  const issueChoiceName = useId();
  const { goalRevisionDetails, specifications } = proposal;
  const fields = [
    ['受け入れ条件', proposal.acceptanceCriteria],
    ['制約', proposal.constraints],
    ['対象外', proposal.outOfScope],
  ] as const;
  return (
    <section className="proposal">
      <h2 ref={headingRef} tabIndex={-1}>{proposal.title}</h2>
      {goalRevisionDetails === undefined ? <MarkdownView text={proposal.objective} /> : <>
        <div className="proposal-revision-details">{goalRevisionDetails}</div>
        <p className="small">承認すると同じゴールの合意が更新されます。実行中のタスクは自動停止しません。</p>
      </>}
      <dl>
        {goalRevisionDetails === undefined && <><dt>リポジトリ</dt><dd>{proposal.repository}</dd></>}
        {(showVerification || goalRevisionDetails !== undefined) && <><dt>{goalRevisionDetails === undefined ? '版' : '案の版'}</dt><dd>{proposal.revision}</dd></>}
        {proposal.quintVerified && <><dt>Quint</dt><dd>検証済み</dd></>}
        {goalRevisionDetails === undefined && fields.map(([name, entries]) => entries.length > 0 && <Fragment key={name}><dt>{name}</dt><dd>
          <ul>{entries.map((entry, index) => <li key={index}><MarkdownView text={entry} /></li>)}</ul>
        </dd></Fragment>)}
      </dl>
      {goalRevisionDetails === undefined && specifications !== undefined && (
        <ProposalSpecifications key={JSON.stringify([proposal.proposalId, proposal.revision])} specifications={specifications} fallbackFocus={headingRef} />
      )}
      {showDecisions && createIssue !== undefined && <fieldset className="scope proposal-issue" disabled={!canDecide}>
        <legend>追跡用 Issue</legend>
        <label><input type="radio" name={issueChoiceName} checked={!createIssue} onChange={() => onIssueChoice(false)} /> 作らない</label>
        <label><input type="radio" name={issueChoiceName} checked={createIssue} onChange={() => onIssueChoice(true)} /> 作る</label>
      </fieldset>}
      <div className="scope">
        {showVerification && <button type="button" disabled={!canVerify} onClick={() => onAct('quint')}>Quintで検証</button>}
        {showDecisions ? <>
          <button type="button" className="primary" disabled={!canDecide} onClick={() => onAct('approve')}>
            {goalRevisionDetails === undefined ? '承認' : '書き直しを承認する'}
          </button>
          <button type="button" disabled={!canDecide} onClick={() => onAct('dismiss')}>見送る</button>
        </> : <p className="small">接続中の daemon では Web から登録案を変更できません。</p>}
        {onRecheck !== undefined && <button type="button" onClick={onRecheck}>結果を確認</button>}
        {onRetry !== undefined && <button type="button" onClick={onRetry}>同じ操作を再試行</button>}
        {onRelease !== undefined && <button type="button" onClick={onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
      </div>
    </section>
  );
}

const NOTATIONS = [
  { key: 'gherkin', label: 'Gherkin' },
  { key: 'quint', label: 'Quint' },
  { key: 'alloy', label: 'Alloy' },
] as const;
type Notation = (typeof NOTATIONS)[number];

function ProposalSpecifications({ specifications, fallbackFocus }: {
  specifications: NonNullable<Proposal['specifications']>;
  fallbackFocus: RefObject<HTMLElement | null>;
}) {
  const [selected, setSelected] = useState<{ notation: Notation; trigger: HTMLButtonElement }>();
  const text = selected === undefined ? undefined : specifications[selected.notation.key];
  const close = () => setSelected(undefined);
  return <>
    <div className="scope">
      {NOTATIONS.map((notation) => {
        const { key, label } = notation;
        return specifications[key] === undefined ? null : <button type="button" key={key} aria-haspopup="dialog"
          onClick={({ currentTarget }) => setSelected({ notation, trigger: currentTarget })}>{label}を表示</button>;
      })}
    </div>
    {selected !== undefined && text !== undefined && <ModalDialog title={selected.notation.label} className="proposal-specification-dialog"
      onCancel={close} restoreFocusTo={selected.trigger} fallbackFocus={fallbackFocus}>
      <pre tabIndex={0}><code>{text}</code></pre>
      <div className="scope modal-dialog-actions">
        <button type="button" data-initial-focus onClick={close}>閉じる</button>
      </div>
    </ModalDialog>}
  </>;
}
