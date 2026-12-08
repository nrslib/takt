import { Component, Fragment, createRef, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import type { ConversationPage, Goal, HistoryCursor, Proposal } from '../../../../src/features/web-ui/director-api.js';
import { MarkdownView, markdownPreview } from '../../shared/markdown-view.js';
import { canSubmit, useDirectorOperations, type Submission } from '../../shared/operations.js';

type Composer = {
  draft: string;
  canSend: boolean;
  status: string;
  onDraft: (value: string) => void;
  onSend: () => void;
};

export function Conversation({ name, target, scope, goal, isDirector, page, before, nextHistory, composer, visible, headingRef, boardRef,
  onFocusedShow, onFocusedHide, onManager, onDirector, onClose, onHistory, refresh }: {
  name: string | undefined;
  target: string;
  scope: string | null;
  goal: Goal | null;
  isDirector: boolean;
  page: ConversationPage | null;
  before: HistoryCursor | null;
  nextHistory: HistoryCursor | null;
  composer: Composer;
  visible: boolean;
  headingRef: Ref<HTMLHeadingElement>;
  boardRef: RefObject<HTMLElement | null> | null;
  onFocusedShow: () => void;
  onFocusedHide: () => void;
  onManager: () => void;
  onDirector: () => void;
  onClose: () => void;
  onHistory: (cursor: HistoryCursor | null) => void;
  refresh: () => void;
}) {
  const { submissions, submit, recheck } = useDirectorOperations(refresh);
  const composing = useRef(false);
  const [lastDecision, setLastDecision] = useState<{ scope: string | null; key: string } | null>(null);
  const proposal = page?.proposal ?? null;
  const proposalKey = proposal === null ? null : JSON.stringify([target, proposal.revision]);
  const decision = proposalKey === null ? undefined : submissions.get(proposalKey);
  const lastStatus = lastDecision?.scope === scope ? submissions.get(lastDecision.key)?.message : undefined;
  const heading = isDirector ? 'Director' : name === undefined ? 'Manager' : `Manager · ${name}`;
  const objective = goal?.objective;
  const goalTitle = useMemo(() => objective === undefined ? '' : markdownPreview(objective), [objective]);

  return (
    <ConversationPanel visible={visible} boardRef={boardRef} onFocusedShow={onFocusedShow} onFocusedHide={onFocusedHide}>
      <header className="conversation-header">
        <div className="heading actions">
          <h1 id="conversation-title" tabIndex={-1} ref={headingRef}>{heading}</h1>
          {goal !== null && <button type="button" aria-label="パネルを閉じる" onClick={onClose}>×</button>}
        </div>
        {goal !== null && (
          <div className="chat-tools">
            <div className="scope" role="group" aria-label="相談相手">
              <button type="button" aria-pressed={!isDirector} onClick={onManager}>担当Manager</button>
              <button type="button" aria-pressed={isDirector} onClick={onDirector}>Director</button>
            </div>
            <details id="goal-details" key={goal.id}>
              <summary><span className="goal-context">
                <span>{goalTitle || goal.goalId}</span><span className="small">ゴールの詳細</span>
              </span></summary>
              <div id="goal-description" tabIndex={0}>
                <MarkdownView text={goal.objective} />
                <p className="small">{goal.repository} · {goal.goalId}</p>
              </div>
            </details>
          </div>
        )}
      </header>
      <div className="conversation-content">
        <div className="history-controls">
          {before !== null && <button type="button" onClick={() => onHistory(null)}>最新の発言</button>}
          {nextHistory !== null && <button type="button" aria-disabled={page === null}
            onClick={() => { if (page !== null) onHistory(nextHistory); }}>前の10件</button>}
        </div>
        <ConversationLog key={scope} name={name ?? 'Manager'} page={page} older={before !== null} />
        <p id="turn-status" className="small" role="status">{page?.running === true ? '応答中' : ''}</p>
        <div id="proposal">
          {proposal !== null && proposalKey !== null && decision?.phase !== 'completed' && (
            <ProposalCard proposal={proposal} decision={decision}
              onDecide={(approve) => {
                if (!visible || !canSubmit(decision)) return;
                setLastDecision({ scope, key: proposalKey });
                void submit(proposalKey, { kind: 'proposal', target, revision: proposal.revision, approve });
              }} onRecheck={() => {
                if (!visible || decision?.phase !== 'unconfirmed') return;
                setLastDecision({ scope, key: proposalKey });
                void recheck(proposalKey);
              }} />
          )}
          <p id="proposal-status" className="small" role="status">{decision?.message ?? lastStatus}</p>
        </div>
        <form id="composer" className="composer" onSubmit={(event) => { event.preventDefault(); composer.onSend(); }}>
          <label htmlFor="message" className="sr-only">メッセージ</label>
          <textarea id="message" placeholder="メッセージを入力" rows={2} required value={composer.draft}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
            onBlur={() => { composing.current = false; }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              event.preventDefault();
              if (!event.repeat && composer.canSend) event.currentTarget.form?.requestSubmit();
            }}
            onChange={(event) => composer.onDraft(event.currentTarget.value)} />
          <div className="actions">
            <button type="submit" className="primary" id="send" disabled={!composer.canSend}>送信</button>
          </div>
        </form>
        <p id="send-status" className="small" role="status">{composer.status}</p>
      </div>
    </ConversationPanel>
  );
}

type PanelProps = {
  visible: boolean;
  children: ReactNode;
  boardRef: RefObject<HTMLElement | null> | null;
  onFocusedShow: () => void;
  onFocusedHide: () => void;
};
type FocusSnapshot = 'conversation' | Element;

class ConversationPanel extends Component<PanelProps, object, FocusSnapshot> {
  private readonly section = createRef<HTMLElement>();

  getSnapshotBeforeUpdate({ visible }: PanelProps): FocusSnapshot | null {
    const section = this.section.current;
    if (section === null || visible === this.props.visible) return null;
    const active = section.ownerDocument.activeElement;
    if (active === null) return null;
    if (visible) return section.contains(active) ? 'conversation' : null;
    return this.props.boardRef?.current?.contains(active) ? active : null;
  }

  componentDidUpdate(_previousProps: PanelProps, _previousState: object, focus?: FocusSnapshot) {
    if (focus === 'conversation') this.props.onFocusedHide();
    else if (focus != null && this.props.boardRef?.current?.getClientRects().length === 0) {
      const { activeElement, body } = focus.ownerDocument;
      if (activeElement === focus || activeElement === body) this.props.onFocusedShow();
    }
  }

  render() {
    return (
      <section ref={this.section} id="conversation" className="conversation" aria-labelledby="conversation-title" hidden={!this.props.visible}>
        {this.props.children}
      </section>
    );
  }
}

function ConversationLog({ page, name, older }: { page: ConversationPage | null; name: string; older: boolean }) {
  const log = useRef<HTMLDivElement>(null);
  const followsLatest = useRef(true);
  const messages = page?.messages;
  const first = messages?.[0];
  const last = messages?.at(-1);
  const range = JSON.stringify([first?.id, first?.role, last?.id, last?.role, messages?.length]);
  useLayoutEffect(() => {
    const node = log.current;
    if (node === null) return;
    if (older) {
      followsLatest.current = true;
      node.scrollTop = 0;
    } else if (followsLatest.current) node.scrollTop = node.scrollHeight;
  }, [range, older]);
  return (
    <div id="messages" className="messages" role="log" aria-label="会話ログ" tabIndex={0} ref={log}
      onScroll={({ currentTarget: node }) => {
        if (!older) followsLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 12;
      }}>
      {messages?.length === 0 && <p className="small">発言はありません。</p>}
      {messages?.map(({ id, role, text }) => (
        <article key={`${id}:${role}`} className="message" data-user={role === 'user' ? '' : undefined}>
          <header>{role === 'user' ? 'あなた' : name}</header><MarkdownView text={text} />
        </article>
      ))}
    </div>
  );
}

function ProposalCard({ proposal, decision, onDecide, onRecheck }: {
  proposal: Proposal;
  decision: Submission | undefined;
  onDecide: (approve: boolean) => void;
  onRecheck: () => void;
}) {
  const fields = [
    ['受け入れ条件', proposal.acceptanceCriteria],
    ['制約', proposal.constraints],
    ['対象外', proposal.outOfScope],
  ] as const;
  return (
    <section className="proposal">
      <h2>登録案</h2><MarkdownView text={proposal.objective} />
      <dl>
        <dt>リポジトリ</dt><dd>{proposal.repository}</dd>
        {fields.map(([name, entries]) => entries.length > 0 && <Fragment key={name}><dt>{name}</dt><dd>
          <ul>{entries.map((entry, index) => <li key={index}><MarkdownView text={entry} /></li>)}</ul>
        </dd></Fragment>)}
      </dl>
      <div className="scope">
        <button type="button" className="primary" disabled={!canSubmit(decision)} onClick={() => onDecide(true)}>承認</button>
        <button type="button" disabled={!canSubmit(decision)} onClick={() => onDecide(false)}>見送る</button>
        {decision?.phase === 'unconfirmed' && <button type="button" onClick={onRecheck}>結果を確認</button>}
      </div>
    </section>
  );
}
