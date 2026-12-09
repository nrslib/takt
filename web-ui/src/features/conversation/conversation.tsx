import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
import { Component, Fragment, createRef, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject, type UIEvent } from 'react';
import type { ConversationPage, Goal, HistoryCursor, Proposal } from '../../../../src/features/web-ui/director-api.js';
import { sendDirectorCommand } from '../../../public/api.js';
import type { useComposer } from './use-composer.js';
import { MarkdownView } from '../../shared/markdown-view.js';
import { canRecheck, canRelease, canRetry, canSubmit, useDirectorOperations, type Submission } from '../../shared/operations.js';

const EDITOR_MIN_HEIGHT = 52;
const EDITOR_MAX_HEIGHT = 240;

export function Conversation({ name, target, scope, goal, goalTitle, isDirector, page, before, nextHistory, composer, conversationAvailable, visible, goalExecution, goalsButton, headingRef, boardRef,
  onFocusedShow, onFocusedHide, onManager, onDirector, onClose, onHistory, refresh, operationIds,
  selectedProposalId, proposalListOpen, proposalFocus, onProposalFocused, onProposalListToggle, onProposalSelect }: {
  name: string | undefined;
  target: string;
  scope: string | null;
  goal: Goal | null;
  goalTitle: string;
  isDirector: boolean;
  page: ConversationPage | null;
  before: HistoryCursor | null;
  nextHistory: HistoryCursor | null;
  composer: ReturnType<typeof useComposer>;
  conversationAvailable: boolean;
  visible: boolean;
  goalExecution: ReactNode;
  goalsButton: ReactNode;
  headingRef: Ref<HTMLHeadingElement>;
  boardRef: RefObject<HTMLElement | null> | null;
  onFocusedShow: () => void;
  onFocusedHide: () => void;
  onManager: () => void;
  onDirector: () => void;
  onClose: () => void;
  onHistory: (cursor: HistoryCursor | null) => void;
  refresh: () => void;
  operationIds: boolean;
  selectedProposalId?: string;
  proposalListOpen: boolean;
  proposalFocus?: string;
  onProposalFocused: () => void;
  onProposalListToggle: (open: boolean) => void;
  onProposalSelect: (id: string) => void;
}) {
  const { submissions, submit, recheck, retry, release } = useDirectorOperations(refresh, operationIds);
  const composing = useRef(false);
  const interrupts = useRef(new Set<string>());
  const [interrupt, setInterrupt] = useState<{ target: string; operationId: string; message: string }>();
  const editor = useRef<HTMLTextAreaElement>(null);
  const feed = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; height: number } | null>(null);
  const [editorSize, setEditorSize] = useState<{ scope: string | null; height: number }>();
  const editorHeight = editorSize?.scope === scope ? editorSize.height : undefined;
  const proposalHeading = useRef<HTMLHeadingElement>(null);
  const [decidedProposals, setDecidedProposals] = useState<ReadonlyMap<string, { target: string; title: string }>>(() => new Map());
  const proposals = page?.proposals ?? [];
  const proposal = proposals.find(({ proposalId }) => proposalId === selectedProposalId);
  const activeProposalId = proposal?.proposalId;
  useLayoutEffect(() => {
    if (!visible || !proposalListOpen || proposalFocus === undefined || proposalFocus !== activeProposalId || proposalHeading.current === null) return;
    proposalHeading.current.focus();
    onProposalFocused();
  }, [visible, proposalListOpen, proposalFocus, activeProposalId, onProposalFocused]);
  const proposalKey = proposal === undefined ? undefined : JSON.stringify([target, proposal.proposalId, proposal.revision]);
  const decision = proposalKey === undefined ? undefined : submissions.get(proposalKey);
  const canDecide = conversationAvailable && canSubmit(decision);
  const priorDecisions = [...decidedProposals].flatMap(([key, entry]) => {
    const result = submissions.get(key);
    return entry.target === target && key !== proposalKey && result !== undefined ? [{ key, title: entry.title, result }] : [];
  });
  const response = !isDirector && conversationAvailable ? page?.runningResponse : undefined;
  const queuedMessages = !isDirector ? page?.queuedMessages ?? 0 : 0;
  const interruptMessage = interrupt?.target === target ? interrupt.message : undefined;
  const heading = isDirector ? 'Director' : name === undefined ? 'Manager' : `Manager · ${name}`;
  const task = goal?.activity !== undefined && 'task' in goal.activity ? goal.activity.task : undefined;

  function interruptResponse(): void {
    if (!visible || response === undefined || interrupts.current.has(response.operationId)) return;
    const { operationId, generation } = response;
    interrupts.current.add(operationId);
    const present = (message: string) => setInterrupt((current) =>
      current?.operationId === operationId ? { ...current, message } : current);
    setInterrupt({ target, operationId, message: '応答の中断を要求中' });
    void sendDirectorCommand({ kind: 'interrupt-response', target, operationId, generation }).then(() => {
      present('応答の中断要求を受け付けました。');
      refresh();
    }).catch((error: unknown) => {
      interrupts.current.delete(operationId);
      present(error instanceof Error ? error.message : String(error));
      refresh();
    });
  }

  function resizeEditor(height: number): void {
    const current = editor.current;
    if (current === null) return;
    const limit = current.offsetHeight + Math.max(0, (feed.current?.clientHeight ?? 0) - 24);
    setEditorSize({ scope, height: Math.max(EDITOR_MIN_HEIGHT, Math.min(EDITOR_MAX_HEIGHT, limit, height)) });
  }

  return (
    <ConversationPanel visible={visible} boardRef={boardRef} onFocusedShow={onFocusedShow} onFocusedHide={onFocusedHide}>
      <header className="conversation-header">
        <div className="heading actions">
          <h1 id="conversation-title" tabIndex={-1} ref={headingRef}>{heading}</h1>
          {goalsButton}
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
                {task !== undefined && <div className="small">
                  <p>タスク · {task.name}</p>
                  {task.workflow !== undefined && <p>ワークフロー · {task.workflow}</p>}
                </div>}
                <MarkdownView text={goal.objective} />
                <p className="small">{goal.repository} · {goal.goalId}</p>
                {goalExecution}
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
        <ConversationFeed key={target} name={name ?? 'Manager'} page={page} older={before !== null} board={goal !== null} feed={feed}>
          <p id="turn-status" className="small" role="status">
            {page?.running === true ? '応答中' : ''}
            {queuedMessages > 0 && `${page?.running === true ? ' · ' : ''}順番待ち ${queuedMessages}件`}
          </p>
          <div id="proposal">
            <details className="proposal-list" open={proposalListOpen} hidden={proposals.length === 0 && composer.proposal === undefined}
              onToggle={(event) => { if (event.target === event.currentTarget) onProposalListToggle(event.currentTarget.open); }}>
              <summary>登録案 ({proposals.length})</summary>
              {composer.proposal !== undefined && <div className="actions">
                <button type="button" disabled={!composer.proposal.canSend} onClick={composer.proposal.onSend}>ゴール案を作成</button>
                {composer.proposal.status !== '' && <p className="small" role="status">{composer.proposal.status}</p>}
                {composer.proposal.onRecheck !== undefined && <button type="button" onClick={composer.proposal.onRecheck}>作成依頼の受付を確認</button>}
                {composer.proposal.onRetry !== undefined && <button type="button" onClick={composer.proposal.onRetry}>同じ作成依頼を再試行</button>}
                {composer.proposal.onRelease !== undefined && <button type="button" onClick={composer.proposal.onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
              </div>}
              <div className="proposal-choices" role="group" aria-label="登録案を選択">
                {proposals.map((candidate) => (
                  <button type="button" key={candidate.proposalId} aria-pressed={candidate.proposalId === proposal?.proposalId}
                    onClick={() => onProposalSelect(candidate.proposalId)}>
                    <span>{candidate.title}</span><span className="small">{candidate.repository}</span>
                  </button>
                ))}
              </div>
              {proposal !== undefined && proposalKey !== undefined && decision?.phase !== 'completed' && (
                <ProposalCard proposal={proposal} headingRef={proposalHeading} decision={decision} canDecide={canDecide}
                  onDecide={(approve) => {
                    if (!visible || !canDecide) return;
                    setDecidedProposals((current) => new Map(current).set(proposalKey, { target, title: proposal.title }));
                    void submit(proposalKey, { kind: 'proposal', target, proposalId: proposal.proposalId, revision: proposal.revision, approve });
                  }} onRecheck={() => {
                    if (!visible || !canRecheck(decision)) return;
                    void recheck(proposalKey);
                  }} onRetry={operationIds && canRetry(decision) ? () => { if (visible) void retry(proposalKey); } : undefined}
                  onRelease={canRelease(decision) ? () => { if (visible) release(proposalKey); } : undefined} />
              )}
            </details>
            <p id="proposal-status" className="small" role="status">{decision?.message}</p>
            {priorDecisions.map(({ key, title, result }) => (
              <div key={key} className="small scope">
                <p role="status">{title} · {result.message}</p>
                {canRecheck(result) && <button type="button" aria-label={`${title}の結果を確認`}
                  onClick={() => { if (visible) void recheck(key); }}>結果を確認</button>}
                {operationIds && canRetry(result) && <button type="button" aria-label={`${title}の同じ操作を再試行`}
                  onClick={() => { if (visible) void retry(key); }}>同じ操作を再試行</button>}
                {canRelease(result) && <button type="button" onClick={() => { if (visible) release(key); }}>{RELEASE_UNCONFIRMED_LABEL}</button>}
              </div>
            ))}
          </div>
        </ConversationFeed>
        <form id="composer" className="composer" onSubmit={(event) => { event.preventDefault(); composer.onSend(); }}>
          <label htmlFor="message" className="sr-only">メッセージ</label>
          <textarea id="message" ref={editor} style={{ height: editorHeight }} placeholder="メッセージを入力" rows={2} required value={composer.draft}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
            onBlur={() => { composing.current = false; }}
            onKeyDown={(event) => {
              if (composing.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === 'Escape' && response !== undefined && !event.defaultPrevented) {
                event.preventDefault();
                event.stopPropagation();
                if (!event.repeat) interruptResponse();
              } else if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault();
                if (!event.repeat && composer.canSend) event.currentTarget.form?.requestSubmit();
              }
            }}
            onChange={(event) => composer.onDraft(event.currentTarget.value)} />
          <div className="actions">
            <button type="submit" className="primary" id="send" disabled={!composer.canSend}>送信</button>
          </div>
          <button type="button" className="composer-resize" aria-label="入力欄の高さを調整（上下キー）"
            onKeyDown={(event) => {
              const height = editor.current?.offsetHeight;
              if (height === undefined || event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              resizeEditor(height + (event.key === 'ArrowUp' ? 16 : -16));
            }}
            onPointerDown={(event) => {
              const height = editor.current?.offsetHeight;
              if (height === undefined || event.button !== 0) return;
              drag.current = { y: event.clientY, height };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (drag.current !== null && event.currentTarget.hasPointerCapture(event.pointerId)) {
                resizeEditor(drag.current.height + drag.current.y - event.clientY);
              }
            }}
            onLostPointerCapture={() => { drag.current = null; }} />
        </form>
        <p id="send-status" className="small" role="status">{composer.status}</p>
        {composer.onRecheck !== undefined && <button type="button" onClick={composer.onRecheck}>送信の受付を確認</button>}
        {composer.onRetry !== undefined && <button type="button" onClick={composer.onRetry}>同じ送信を再試行</button>}
        {composer.onRelease !== undefined && <button type="button" onClick={composer.onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
        {interruptMessage !== undefined && <p className="small" role="status">{interruptMessage}</p>}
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

  componentDidUpdate(previousProps: PanelProps, _previousState: object, focus?: FocusSnapshot) {
    const boardHidden = this.props.boardRef?.current?.getClientRects().length === 0;
    if (!previousProps.visible && this.props.visible && boardHidden) this.section.current?.scrollIntoView({ block: 'start' });
    if (focus === 'conversation') this.props.onFocusedHide();
    else if (focus != null && boardHidden) {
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

function ConversationFeed({ page, name, older, board, feed, children }: {
  page: ConversationPage | null;
  name: string;
  older: boolean;
  board: boolean;
  feed: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const log = useRef<HTMLDivElement>(null);
  const scrollArea = board ? feed : log;
  const followsLatest = useRef(true);
  const messages = page?.messages;
  const first = messages?.[0];
  const last = messages?.at(-1);
  const range = JSON.stringify([first?.id, first?.role, last?.id, last?.role, messages?.length]);
  useLayoutEffect(() => {
    const node = scrollArea.current;
    if (node === null) return;
    if (older) {
      followsLatest.current = true;
      node.scrollTop = 0;
    } else if (followsLatest.current) node.scrollTop = node.scrollHeight;
  }, [range, older, scrollArea]);
  function rememberScroll({ currentTarget: node }: UIEvent<HTMLDivElement>): void {
    if (!older) followsLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < 12;
  }
  return (
    <div className="conversation-feed" ref={feed} onScroll={board ? rememberScroll : undefined}
      tabIndex={board ? 0 : undefined} role={board ? 'region' : undefined} aria-label={board ? '会話と登録案' : undefined}>
      <div id="messages" className="messages" role="log" aria-label="会話ログ" tabIndex={board ? undefined : 0}
        ref={board ? undefined : scrollArea} onScroll={board ? undefined : rememberScroll}>
        {messages?.length === 0 && <p className="small">発言はありません。</p>}
        {messages?.map(({ id, role, text }) => (
          <article key={`${id}:${role}`} className="message" data-user={role === 'user' ? '' : undefined}>
            <header>{role === 'user' ? 'あなた' : name}</header><MarkdownView text={text} />
          </article>
        ))}
      </div>
      {children}
    </div>
  );
}

function ProposalCard({ proposal, headingRef, decision, canDecide, onDecide, onRecheck, onRetry, onRelease }: {
  proposal: Proposal;
  headingRef: Ref<HTMLHeadingElement>;
  decision: Submission | undefined;
  canDecide: boolean;
  onDecide: (approve: boolean) => void;
  onRecheck: () => void;
  onRetry?: () => void;
  onRelease?: () => void;
}) {
  const fields = [
    ['受け入れ条件', proposal.acceptanceCriteria],
    ['制約', proposal.constraints],
    ['対象外', proposal.outOfScope],
  ] as const;
  return (
    <section className="proposal">
      <h2 ref={headingRef} tabIndex={-1}>{proposal.title}</h2><MarkdownView text={proposal.objective} />
      <dl>
        <dt>リポジトリ</dt><dd>{proposal.repository}</dd>
        {fields.map(([name, entries]) => entries.length > 0 && <Fragment key={name}><dt>{name}</dt><dd>
          <ul>{entries.map((entry, index) => <li key={index}><MarkdownView text={entry} /></li>)}</ul>
        </dd></Fragment>)}
      </dl>
      <div className="scope">
        <button type="button" className="primary" disabled={!canDecide} onClick={() => onDecide(true)}>承認</button>
        <button type="button" disabled={!canDecide} onClick={() => onDecide(false)}>見送る</button>
        {canRecheck(decision) && <button type="button" onClick={onRecheck}>結果を確認</button>}
        {onRetry !== undefined && <button type="button" onClick={onRetry}>同じ操作を再試行</button>}
        {onRelease !== undefined && <button type="button" onClick={onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
      </div>
    </section>
  );
}
