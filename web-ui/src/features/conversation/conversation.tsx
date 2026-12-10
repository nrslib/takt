import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
import { Component, Fragment, createRef, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import type { ConversationPage, DirectorCommand, Goal, Proposal } from '../../../../src/features/web-ui/director-api.js';
import { sendDirectorCommand } from '../../../public/api.js';
import type { useComposer } from './use-composer.js';
import type { useConversationHistory } from './use-conversation-history.js';
import { ConversationFeed, type FeedPosition } from './conversation-feed.js';
import { MarkdownView } from '../../shared/markdown-view.js';
import { canRecheck, canRelease, canRetry, canSubmit, isUnresolved, useDirectorOperations } from '../../shared/operations.js';

type ProposalAction = 'approve' | 'dismiss' | 'quint';

const EDITOR_MIN_HEIGHT = 52;
const EDITOR_MAX_HEIGHT = 240;

export function Conversation({ name, target, scope, goal, goalTitle, isDirector, page, history, latestJump, composer, conversationAvailable, visible, goalExecution, headingRef, boardRef,
  onFocusedShow, onFocusedHide, onManager, onDirector, onClose, onAnswerGoal, refresh, operationIds,
  selectedProposalId, proposalListOpen, proposalFocus, onProposalFocused, onProposalListToggle, onProposalSelect }: {
  name: string | undefined;
  target: string;
  scope: string | null;
  goal: Goal | null;
  goalTitle: string;
  isDirector: boolean;
  page: ConversationPage | null;
  history: ReturnType<typeof useConversationHistory>;
  latestJump: number;
  composer: ReturnType<typeof useComposer>;
  conversationAvailable: boolean;
  visible: boolean;
  goalExecution: ReactNode;
  headingRef: Ref<HTMLHeadingElement>;
  boardRef: RefObject<HTMLElement | null> | null;
  onFocusedShow: () => void;
  onFocusedHide: () => void;
  onManager: () => void;
  onDirector: () => void;
  onClose: () => void;
  onAnswerGoal?: (opener: HTMLButtonElement) => void;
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
  const feedPositions = useRef(new Map<string, FeedPosition>());
  const positionKey = goal === null ? target : `board:${target}`;
  const drag = useRef<{ y: number; height: number } | null>(null);
  const [editorSize, setEditorSize] = useState<{ scope: string | null; height: number }>();
  const editorHeight = editorSize?.scope === scope ? editorSize.height : undefined;
  const proposalHeading = useRef<HTMLHeadingElement>(null);
  const submittingProposal = useRef(new Set<string>());
  const [proposalOperations, setProposalOperations] = useState<ReadonlyMap<string, {
    target: string; proposalId: string; title: string; action: ProposalAction;
  }>>(() => new Map());
  const proposals = page?.proposals ?? [];
  const proposal = proposals.find(({ proposalId }) => proposalId === selectedProposalId);
  const activeProposalId = proposal?.proposalId;
  useLayoutEffect(() => {
    if (!visible || !proposalListOpen || proposalFocus === undefined || proposalFocus !== activeProposalId || proposalHeading.current === null) return;
    proposalHeading.current.focus();
    onProposalFocused();
  }, [visible, proposalListOpen, proposalFocus, activeProposalId, onProposalFocused]);
  const proposalKey = proposal === undefined ? undefined : JSON.stringify([target, proposal.proposalId, proposal.revision]);
  const verificationKey = proposal === undefined ? undefined : JSON.stringify([target, proposal.proposalId, proposal.revision, 'quint']);
  const decision = proposalKey === undefined ? undefined : submissions.get(proposalKey);
  const verification = verificationKey === undefined ? undefined : submissions.get(verificationKey);
  const observedVerification = proposal !== undefined && page?.verifyingProposal?.proposalId === proposal.proposalId;
  const lockedProposal = observedVerification || [...proposalOperations].some(([key, entry]) => {
    const result = submissions.get(key);
    return entry.target === target && entry.proposalId === activeProposalId && result !== undefined && isUnresolved(result);
  });
  const showDecisions = page?.proposalDecisionsUnavailable !== true;
  const canDecide = showDecisions && conversationAvailable && !lockedProposal && canSubmit(decision);
  const showVerification = page?.quintProposalVerification === true;
  const showIssueChoice = page?.proposalIssueChoice === true;
  const issueChoiceKey = visible && proposalListOpen && showIssueChoice ? proposalKey : undefined;
  const [issueChoice, setIssueChoice] = useState<{ key?: string; create: boolean }>({ create: false });
  if (issueChoice.key !== issueChoiceKey) setIssueChoice({ key: issueChoiceKey, create: false });
  const createIssue = issueChoice.key === issueChoiceKey && issueChoice.create;
  const canVerify = showVerification && canDecide && canSubmit(verification);
  const priorDecisions = [...proposalOperations].flatMap(([key, entry]) => {
    const result = submissions.get(key);
    if (entry.target !== target || key === proposalKey || key === verificationKey || result === undefined) return [];
    return [{ key, title: entry.action === 'quint' ? `${entry.title} · Quint` : entry.title, result }];
  });
  const currentCheck = proposalKey !== undefined && decision !== undefined && isUnresolved(decision) ? { key: proposalKey, result: decision }
    : verificationKey !== undefined && verification !== undefined && isUnresolved(verification) ? { key: verificationKey, result: verification } : undefined;
  const response = !isDirector && conversationAvailable ? page?.runningResponse : undefined;
  const queuedMessages = !isDirector ? page?.queuedMessages ?? 0 : 0;
  const interruptMessage = interrupt?.target === target ? interrupt.message : undefined;
  const hiddenHeading = isDirector && boardRef === null;
  const heading = isDirector ? 'Director' : name === undefined ? 'Manager' : `Manager · ${name}`;
  const task = goal?.activity !== undefined && 'task' in goal.activity ? goal.activity.task : undefined;

  function actOnProposal(action: ProposalAction): void {
    const key = action === 'quint' ? verificationKey : proposalKey;
    if (!visible || proposal === undefined || key === undefined || !(action === 'quint' ? canVerify : canDecide)) return;
    const { proposalId, revision, title } = proposal;
    const scopeKey = JSON.stringify([target, proposalId]);
    if (submittingProposal.current.has(scopeKey)) return;
    submittingProposal.current.add(scopeKey);
    setProposalOperations((current) => new Map(current).set(key, { target, proposalId, title, action }));
    const reference = { target, proposalId, revision };
    const command: DirectorCommand = action === 'quint' ? { kind: 'verify-proposal-quint', ...reference }
      : action === 'dismiss' ? { kind: 'proposal', ...reference, approve: false }
        : { kind: 'proposal', ...reference, approve: true, ...(showIssueChoice ? { createIssue } : {}) };
    void submit(key, command).finally(() => { submittingProposal.current.delete(scopeKey); });
  }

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
        <div className={hiddenHeading ? undefined : 'heading actions'}>
          <h1 id="conversation-title" tabIndex={-1} ref={headingRef} className={hiddenHeading ? 'sr-only' : undefined}>{heading}</h1>
          {goal !== null && <button type="button" aria-label="パネルを閉じる" onClick={onClose}>×</button>}
        </div>
        {goal !== null && (
          <div className="chat-tools">
            <div className="scope" role="group" aria-label="相談相手">
              <button type="button" aria-pressed={!isDirector} onClick={onManager}>担当Manager</button>
              <button type="button" aria-pressed={isDirector} onClick={onDirector}>Director</button>
              {onAnswerGoal !== undefined && <button className="answer-goal" type="button" aria-haspopup="dialog" aria-controls="inbox"
                onClick={(event) => onAnswerGoal(event.currentTarget)}>回答する</button>}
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
        {visible && <ConversationFeed key={positionKey} name={name ?? 'Manager'} loaded={page !== null} board={goal !== null} feed={feed}
          {...history} jump={latestJump} position={feedPositions.current.get(positionKey)} onPosition={(position) => {
            const saved = feedPositions.current;
            saved.delete(positionKey);
            saved.set(positionKey, position);
            if (saved.size > 2) saved.delete(saved.keys().next().value!);
          }}>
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
                <ProposalCard proposal={proposal} headingRef={proposalHeading} canDecide={canDecide}
                  showDecisions={showDecisions} createIssue={showIssueChoice ? createIssue : undefined}
                  onIssueChoice={(create) => { if (canDecide && issueChoiceKey !== undefined) setIssueChoice({ key: issueChoiceKey, create }); }}
                  showVerification={showVerification} canVerify={canVerify} onAct={actOnProposal}
                  onRecheck={currentCheck?.key !== undefined && canRecheck(currentCheck.result)
                    ? () => { if (visible) void recheck(currentCheck.key); } : undefined}
                  onRetry={currentCheck?.key !== undefined && operationIds && canRetry(currentCheck.result)
                    ? () => { if (visible) void retry(currentCheck.key); } : undefined}
                  onRelease={currentCheck?.key !== undefined && canRelease(currentCheck.result)
                    ? () => { if (visible) release(currentCheck.key); } : undefined} />
              )}
            </details>
            <p id="proposal-status" className="small" role="status">{decision?.message}</p>
            {(observedVerification || verification !== undefined) && <p className="small" role="status">
              {observedVerification ? 'Quintで検証中' : verification?.message}
            </p>}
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
        </ConversationFeed>}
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

function ProposalCard({ proposal, headingRef, canDecide, showDecisions, createIssue, onIssueChoice, showVerification, canVerify, onAct, onRecheck, onRetry, onRelease }: {
  proposal: Proposal;
  headingRef: Ref<HTMLHeadingElement>;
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
        {showVerification && <><dt>版</dt><dd>{proposal.revision}</dd></>}
        {proposal.quintVerified && <><dt>Quint</dt><dd>検証済み</dd></>}
        {fields.map(([name, entries]) => entries.length > 0 && <Fragment key={name}><dt>{name}</dt><dd>
          <ul>{entries.map((entry, index) => <li key={index}><MarkdownView text={entry} /></li>)}</ul>
        </dd></Fragment>)}
      </dl>
      {showDecisions && createIssue !== undefined && <fieldset className="scope proposal-issue" disabled={!canDecide}>
        <legend>追跡用 Issue</legend>
        <label><input type="radio" name="registration-issue" checked={!createIssue} onChange={() => onIssueChoice(false)} /> 作らない</label>
        <label><input type="radio" name="registration-issue" checked={createIssue} onChange={() => onIssueChoice(true)} /> 作る</label>
      </fieldset>}
      <div className="scope">
        {showVerification && <button type="button" disabled={!canVerify} onClick={() => onAct('quint')}>Quintで検証</button>}
        {showDecisions ? <>
          <button type="button" className="primary" disabled={!canDecide} onClick={() => onAct('approve')}>承認</button>
          <button type="button" disabled={!canDecide} onClick={() => onAct('dismiss')}>見送る</button>
        </> : <p className="small">接続中の daemon では Web から登録案を変更できません。</p>}
        {onRecheck !== undefined && <button type="button" onClick={onRecheck}>結果を確認</button>}
        {onRetry !== undefined && <button type="button" onClick={onRetry}>同じ操作を再試行</button>}
        {onRelease !== undefined && <button type="button" onClick={onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
      </div>
    </section>
  );
}
