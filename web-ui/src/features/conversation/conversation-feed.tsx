import { AttachmentLabel } from './conversation-attachment.js';
import { Component, createRef, type ReactNode, type RefObject } from 'react';
import type { ConversationPage, HistoryEntry } from '../../../../src/features/web-ui/director-api.js';
import { MarkdownView } from '../../shared/markdown-view.js';
import { t } from '../../../public/i18n.js';

export type FeedPosition = { top: number; following: boolean; clearedThrough: number };
type FeedProps = {
  name: string;
  messages: readonly HistoryEntry[];
  loaded: boolean;
  historyStatus?: ConversationPage['historyStatus'];
  board: boolean;
  feed: RefObject<HTMLDivElement | null>;
  position?: FeedPosition;
  onPosition: (position: FeedPosition) => void;
  loadOlder: () => void;
  canLoadOlder: boolean;
  loadingOlder: boolean;
  olderFailed: boolean;
  canRetryOlder: boolean;
  clearedThrough: number;
  reset: boolean;
  latestDisconnected: boolean;
  onLatest: () => void;
  jump: number;
  children: ReactNode;
};
type ScrollAnchor = { element: Element; top: number };
const LATEST_LABEL = '最新の発言へ戻る';

export class ConversationFeed extends Component<FeedProps, { following: boolean }, ScrollAnchor | null> {
  private readonly log = createRef<HTMLDivElement>();
  private atTop = false;
  private restored = false;
  private savedPosition() {
    return this.props.position?.clearedThrough === this.props.clearedThrough ? this.props.position : undefined;
  }

  state = { following: this.savedPosition()?.following ?? true };

  private viewport() { return this.props.board ? this.props.feed.current : this.log.current; }

  componentDidMount(): void { this.updatePosition(); }

  getSnapshotBeforeUpdate(previous: FeedProps): ScrollAnchor | null {
    if (this.state.following || previous.jump !== this.props.jump
      || previous.clearedThrough !== this.props.clearedThrough || this.props.reset) return null;
    const { messages } = this.props;
    if (previous.messages === messages || previous.messages.length === 0 || messages.length === 0) return null;
    if (previous.messages.length === messages.length && previous.messages.every(({ id, role }, index) =>
      messages[index]?.id === id && messages[index]?.role === role)) return null;
    const viewport = this.viewport();
    const log = this.log.current;
    if (viewport === null || log === null) return null;
    const bounds = viewport.getBoundingClientRect();
    const retained = new Set(messages.map(({ id, role }) => `${id}:${role}`));
    for (const element of log.children) {
      const key = element.getAttribute('data-message-key');
      if (key === null || !retained.has(key)) continue;
      const rect = element.getBoundingClientRect();
      if (rect.top >= bounds.bottom) break;
      if (rect.bottom > bounds.top) return { element, top: rect.top - bounds.top };
    }
    return null;
  }

  componentDidUpdate(previous: FeedProps, _state: { following: boolean }, anchor: ScrollAnchor | null): void {
    if (previous.jump !== this.props.jump || previous.clearedThrough !== this.props.clearedThrough
      || this.props.reset && !previous.reset
      || this.state.following && !previous.latestDisconnected && this.props.latestDisconnected) this.goToLatest();
    else this.updatePosition(anchor, !previous.canLoadOlder && this.props.canLoadOlder && this.atTop);
  }

  private updatePosition(anchor: ScrollAnchor | null = null, recoveredAtTop = false): void {
    const viewport = this.viewport();
    if (viewport === null) return;
    if (!this.restored && this.props.messages.length > 0) {
      this.restored = true;
      const position = this.savedPosition();
      if (!this.state.following && position !== undefined) viewport.scrollTop = position.top;
    }
    if (anchor !== null && anchor.element.isConnected && !this.state.following) {
      viewport.scrollTop += anchor.element.getBoundingClientRect().top - viewport.getBoundingClientRect().top - anchor.top;
    } else if (this.state.following) viewport.scrollTop = viewport.scrollHeight;
    if (this.props.canLoadOlder && (viewport.scrollHeight - viewport.clientHeight <= 1
      || recoveredAtTop && viewport.scrollTop <= 1)) this.requestOlder();
  }

  private requestOlder = (): void => {
    if (this.state.following) this.setState({ following: false });
    this.props.loadOlder();
  };

  private onScroll = (): void => {
    const viewport = this.viewport();
    if (viewport === null) return;
    const atTop = viewport.scrollTop <= 1;
    const reachedTop = atTop && !this.atTop;
    this.atTop = atTop;
    if (reachedTop && this.props.canLoadOlder) {
      this.savePosition(viewport, false);
      this.requestOlder();
    } else if (viewport.scrollHeight - viewport.clientHeight > 1) {
      const following = viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight < 12;
      if (this.state.following !== following) this.setState({ following });
      this.savePosition(viewport, following);
    }
  };

  private savePosition(viewport: HTMLDivElement, following: boolean): void {
    this.props.onPosition({ top: viewport.scrollTop, following, clearedThrough: this.props.clearedThrough });
  }

  private goToLatest = (): void => {
    const viewport = this.viewport();
    if (viewport === null) return;
    this.props.onLatest();
    this.setState({ following: true });
    viewport.scrollTop = viewport.scrollHeight;
    this.savePosition(viewport, true);
  };

  render() {
    const { messages, loaded, name, board, feed, children, historyStatus, loadingOlder, olderFailed, canRetryOlder } = this.props;
    const showLatest = (!this.state.following || this.props.latestDisconnected) && messages.length > 0;
    const latest = showLatest && <button type="button" className="jump-to-latest" aria-label={LATEST_LABEL} title={LATEST_LABEL}
      onClick={(event) => {
        if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) this.viewport()?.focus({ preventScroll: true });
        this.goToLatest();
      }}><span aria-hidden="true">↓</span></button>;
    const log = <div id="messages" className={board ? 'messages' : 'messages conversation-scrollport'} role="log" aria-label="会話ログ" tabIndex={board ? undefined : 0}
      ref={this.log} onScroll={board ? undefined : this.onScroll}>
      {historyStatus === 'preparing' && <p className="small" role="status">履歴を読み込み中</p>}
      {historyStatus === 'unavailable' && <p className="small" role="status">履歴を取得できません。</p>}
      {loaded && historyStatus === undefined && messages.length === 0 && <p className="small">発言はありません。</p>}
      {messages.map(({ id, role, text, speech, operationNotice, attachment, goalProposalRequest, proposalImages }) => <article key={`${id}:${role}`} className="message" data-message-key={`${id}:${role}`}
        data-user={role === 'user' && goalProposalRequest === undefined ? '' : undefined}
        data-goal-proposal={goalProposalRequest === undefined ? undefined : ''} data-speech={speech === true ? '' : undefined}
        data-operation-notice={operationNotice === true ? '' : undefined}>
        {goalProposalRequest === undefined ? <>
          <header>{role === 'user' ? 'あなた' : name}</header>
          {attachment !== undefined && <div className="message-attachment"><AttachmentLabel attachment={attachment} /></div>}
          <MarkdownView text={text} />
        </> : <>
          <header>{t(`director.proposal.operation.${goalProposalRequest.mode}`)}</header>
          {goalProposalRequest.comment !== undefined && <p className="goal-proposal-comment">{goalProposalRequest.comment}</p>}
          {proposalImages !== undefined && <p className="goal-proposal-comment">{proposalImages.join(' ')}</p>}
        </>}
      </article>)}
    </div>;
    return <>
      {(loadingOlder || olderFailed) && <div className="history-controls">
        {loadingOlder && <span className="small" role="status">履歴を読み込み中</span>}
        {olderFailed && <>
          <span className="small" role="status">履歴を取得できません。</span>
          {canRetryOlder && <button type="button" onClick={this.requestOlder}>履歴を再試行</button>}
        </>}
      </div>}
      <div className="conversation-feed-frame">
        <div className={board ? 'conversation-feed conversation-scrollport' : 'conversation-feed'} ref={feed} onScroll={board ? this.onScroll : undefined}
          tabIndex={board ? 0 : undefined} role={board ? 'region' : undefined} aria-label={board ? '会話と登録案' : undefined}>
          {board ? log : <div className="conversation-log-frame">{log}{latest}</div>}
          {children}
        </div>
        {board && latest}
      </div>
    </>;
  }
}
