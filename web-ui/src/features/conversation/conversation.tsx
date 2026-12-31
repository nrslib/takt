import { ComposerImage } from './composer-image.js';
import { t } from '../../../public/i18n.js';
import { GoalProposalDialog } from './goal-proposal-dialog.js';
import { RELEASE_UNCONFIRMED_LABEL } from '../../shared/acceptance.js';
import { Component, createRef, useRef, useState, type ReactNode, type Ref, type RefObject } from 'react';
import type { ConversationPage, Goal, RunningResponse } from '../../../../src/features/web-ui/director-api.js';
import { sendDirectorCommand } from '../../../public/api.js';
import { t } from '../../../public/i18n.js';
import type { useComposer } from './use-composer.js';
import type { useConversationHistory } from './use-conversation-history.js';
import { ConversationFeed, type FeedPosition } from './conversation-feed.js';
import { ResponseToolRow } from './response-tool-row.js';
import { AttachmentLabel, type AttachmentPreview } from './conversation-attachment.js';
import { ComposerAttachment } from '../../shared/composer-attachment.js';
import { PendingOperations } from '../../shared/pending-operations.js';
import { MarkdownView } from '../../shared/markdown-view.js';
import { managerTargetLabel } from '../../shared/director-target.js';
import { SavedGoalDetailsPanel } from '../goal-controls/saved-goal-details.js';
import { useSpeechInput } from '../../shared/use-speech-input.js';
import { SpeechInputButton } from '../../shared/speech-input-button.js';

const EDITOR_MIN_HEIGHT = 52;
const EDITOR_MAX_HEIGHT = 240;

type InterruptAttempt = { response: RunningResponse; error?: string };

function isSameResponse(previous: RunningResponse | undefined, observed: RunningResponse | undefined): boolean {
  return previous !== undefined && observed !== undefined
    && previous.operationId === observed.operationId && previous.generation === observed.generation;
}

export function Conversation({ name, target, scope, goal, goalTitle, isDirector, page, history, latestJump, composer, conversationAvailable, visible, attachment, attachmentStatus, onUpdateAttachment, goalExecution, headingRef, boardRef,
  onFocusedShow, onFocusedHide, onManager, onDirector, onClose, onAnswerGoal, refresh, proposals }: {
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
  attachment: (AttachmentPreview & {
    fromBoard: boolean; expanded?: boolean; openRef?: Ref<HTMLButtonElement>;
    onOpen?: (button: HTMLButtonElement) => void; onRemove: () => void;
  }) | null;
  attachmentStatus?: string;
  onUpdateAttachment?: () => void;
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
  proposals: ReactNode;
}) {
  const composing = useRef(false);
  const requestedInterrupts = useRef(new Map<string, RunningResponse>());
  const [interrupts, setInterrupts] = useState<ReadonlyMap<string, InterruptAttempt>>(() => new Map());
  const editor = useRef<HTMLTextAreaElement>(null);
  const speech = useSpeechInput(JSON.stringify([target, scope]), visible && composer.canCompose, composer.onAppendDraft);
  const proposal = composer.proposal;
  const goalDetails = useRef<HTMLDetailsElement>(null);
  const goalSummary = useRef<HTMLElement>(null);
  const [expandedGoal, setExpandedGoal] = useState<string>();
  if (expandedGoal !== undefined && expandedGoal !== goal?.id) setExpandedGoal(undefined);
  const feed = useRef<HTMLDivElement>(null);
  const feedPositions = useRef(new Map<string, FeedPosition>());
  const positionKey = goal === null ? target : `board:${target}`;
  const drag = useRef<{ y: number; height: number } | null>(null);
  const [editorSize, setEditorSize] = useState<{ scope: string | null; height: number }>();
  const editorHeight = editorSize?.scope === scope ? editorSize.height : undefined;
  const response = conversationAvailable ? page?.runningResponse : undefined;
  const running = conversationAvailable && page?.running === true;
  const progress = running ? page?.responseProgress : undefined;
  const queuedMessages = page?.queuedMessages ?? 0;
  const interrupt = interrupts.get(target);
  const matchesInterrupt = isSameResponse(interrupt?.response, response);
  const interruptMessage = matchesInterrupt ? interrupt?.error : undefined;
  const interrupting = matchesInterrupt && interruptMessage === undefined;
  const heading = isDirector ? 'Director' : name === undefined ? 'Manager' : managerTargetLabel(name);
  const model = page?.conversationModel;
  const modelLabel = page === null || model === 'loading' ? t('conversation.loading')
    : !conversationAvailable || model === null ? t('conversation.unavailable')
      : model === undefined ? t('conversation.legacy')
        : `${model.provider} · ${model.model ?? t('conversation.default')}`;
  const task = goal?.activity !== undefined && 'tasks' in goal.activity ? goal.activity.tasks[0] : undefined;

  function interruptResponse(): void {
    if (!visible || response === undefined || isSameResponse(requestedInterrupts.current.get(target), response)) return;
    requestedInterrupts.current.set(target, response);
    setInterrupts((current) => new Map(current).set(target, { response }));
    void sendDirectorCommand({ kind: 'interrupt-response', target, ...response }).then(refresh).catch((error: unknown) => {
      if (requestedInterrupts.current.get(target) === response) {
        requestedInterrupts.current.delete(target);
        const message = error instanceof Error ? error.message : String(error);
        setInterrupts((current) => new Map(current).set(target, { response, error: message }));
      }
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
          {goal !== null && <button type="button" className="close-conversation" aria-label="パネルを閉じる" onClick={onClose}>×</button>}
          <div className="conversation-model small">
            <span title={modelLabel}><span className="model-label">{t('conversation.model')} · </span>{modelLabel}</span>
            <button type="button" disabled={!visible || !conversationAvailable || !composer.canClear}
              onClick={() => { if (visible && conversationAvailable) composer.onClear(heading); }}>
              {t('conversation.clear')}
            </button>
          </div>
          {composer.clearStatus && <span className="small" role="alert">{composer.clearStatus}</span>}
        </div>
        {goal !== null && (
          <div className="chat-tools">
            <div className="scope" role="group" aria-label="相談相手">
              <button type="button" aria-pressed={!isDirector} onClick={onManager}>担当Manager</button>
              <button type="button" aria-pressed={isDirector} onClick={onDirector}>Director</button>
              {onAnswerGoal !== undefined && <button className="answer-goal" type="button" aria-haspopup="dialog"
                onClick={(event) => onAnswerGoal(event.currentTarget)}>回答する</button>}
            </div>
            <details id="goal-details" key={goal.id} ref={goalDetails} onToggle={(event) => {
              if (event.currentTarget === event.target) setExpandedGoal(event.currentTarget.open ? goal.id : undefined);
            }}>
              <summary ref={goalSummary}><span className="goal-context">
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
              {visible && expandedGoal === goal.id && <SavedGoalDetailsPanel key={JSON.stringify([goal.id, goal.acceptanceCriteriaVersion])}
                goalId={goal.id} acceptanceCriteriaVersion={goal.acceptanceCriteriaVersion} fallbackFocus={goalSummary} refresh={refresh} />}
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
          {proposals}
        </ConversationFeed>}
        {visible && (running || queuedMessages > 0) && <div id="turn-status" className="small conversation-turn-status" role="status">
          <div>
            {running && <span className="response-indicator">
              <span className="response-indicator-dots" aria-hidden="true"><span /><span /><span /></span>
              {interrupting ? '中断中' : progress?.label ?? '応答中'}
            </span>}
            {queuedMessages > 0 && `${running ? ' · ' : ''}順番待ち ${queuedMessages}件`}
          </div>
          {progress !== undefined && progress.tools.length > 0 && <ul className="conversation-tool-list" aria-label="ツールの進行状況">
            {progress.tools.map((tool) => <ResponseToolRow key={tool.id} tool={tool} />)}
          </ul>}
        </div>}
        <form id="composer" className="composer" onSubmit={(event) => {
          event.preventDefault();
          speech.cancel();
          composer.onSend();
        }}>
          <button type="button" className="composer-resize" aria-label="入力欄の高さを調整（上下キー）"
            onKeyDown={(event) => {
              const height = editor.current?.offsetHeight;
              if (height === undefined || event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              resizeEditor(height + (event.key === 'ArrowUp' ? 16 : -16));
            }}
            onPointerDown={(event) => {
              const height = editor.current?.offsetHeight;
              if (height === undefined || !event.isPrimary || event.button !== 0) return;
              drag.current = { y: event.clientY, height };
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={(event) => {
              if (drag.current !== null && event.currentTarget.hasPointerCapture(event.pointerId)) {
                resizeEditor(drag.current.height + drag.current.y - event.clientY);
              }
            }}
            onLostPointerCapture={() => { drag.current = null; }} />
          {attachment !== null && <ComposerAttachment label={<AttachmentLabel attachment={attachment} />}
            onRemove={attachment.onRemove} disclosure={{
              details: attachment.fromBoard ? 'goal-details' : attachment.kind === 'notice' ? 'selected-detail' : 'goal-popup',
              expanded: attachment.expanded,
              ref: attachment.openRef, onOpen: (button) => {
                if (attachment.fromBoard && goalDetails.current !== null) {
                  goalDetails.current.open = true;
                  goalSummary.current?.focus();
                } else attachment.onOpen?.(button);
              },
            }} />}
          {attachmentStatus !== undefined && <div className="small attachment-status">
            <p role="status">{attachmentStatus}</p>
            {onUpdateAttachment !== undefined && <button type="button" onClick={onUpdateAttachment}>最新の版を添付</button>}
          </div>}
          {composer.draftConflict !== undefined && <p className="small attachment-status" role="status">
            {composer.draftConflict}
          </p>}
          {composer.images.length > 0 && <ul className="composer-images" aria-label="添付画像">
            {composer.images.map(({ file, id }, index) => <ComposerImage key={id} file={file} index={index + 1}
              remove={() => { composer.removeImage(id); editor.current?.focus(); }} />)}
          </ul>}
          {composer.imageError !== undefined && <p className="small attachment-status" role="status">{composer.imageError}</p>}
          <label htmlFor="message" className="sr-only">メッセージ</label>
          <textarea id="message" ref={editor} style={{ height: editorHeight }}
            placeholder="メッセージを入力" rows={2}
            required={composer.images.length === 0} value={composer.draft}
            onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
            onBlur={() => { composing.current = false; }}
            onPaste={(event) => {
              const images = [...event.clipboardData.files].filter(({ type }) => type.startsWith('image/'));
              if (images.length === 0) return;
              if (event.clipboardData.getData('text/plain') === '') event.preventDefault();
              composer.onImages(images);
            }}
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
            <SpeechInputButton speech={speech} />
            <div className="composer-send-actions">
              {proposal !== undefined && <button type="button" aria-haspopup="dialog" disabled={!proposal.canOpen} onClick={(event) => {
                event.currentTarget.focus();
                proposal.onOpen();
              }}>{t('director.proposal.open')}</button>}
              <button type="submit" className="primary" id="send" disabled={!composer.canSend}>送信</button>
            </div>
          </div>
        </form>
        {visible && proposal !== undefined && <GoalProposalDialog proposal={proposal} composerInput={editor} />}
        <p id="send-status" className="small" role="status">{composer.status}</p>
        {composer.onRecheck !== undefined && <button type="button" onClick={composer.onRecheck}>送信の受付を確認</button>}
        {composer.onRetry !== undefined && <button type="button" onClick={composer.onRetry}>同じ送信を再試行</button>}
        {composer.onRelease !== undefined && <button type="button" onClick={composer.onRelease}>{RELEASE_UNCONFIRMED_LABEL}</button>}
        <PendingOperations title="受付を確認する送信" operations={composer.pending}
          resultLabel="送信の受付を確認" retryLabel="同じ送信を再試行" />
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
