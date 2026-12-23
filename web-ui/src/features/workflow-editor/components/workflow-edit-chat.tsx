import { useEffect, useRef, useState, type Ref } from 'react';
import { requestWorkflowEdit, type WorkflowChatMessage, type WorkflowEditorScope } from '../../../../public/api.js';
import { AttachmentText, ComposerAttachment } from '../../../shared/composer-attachment.js';
import { EditorChatActivity, EditorChatTranscript } from '../../../shared/editor-chat.js';
import { useSpeechInput } from '../../../shared/use-speech-input.js';
import { SpeechInputButton } from '../../../shared/speech-input-button.js';

interface Proposal { before: string; after: string }

const CHAT_LABEL = 'AIと作る';

export function WorkflowEditChatToggle({ ref, canvas, onOpen }: {
  ref: Ref<HTMLButtonElement>;
  canvas: boolean;
  onOpen: () => void;
}) {
  return <button type="button" ref={ref} className={canvas ? 'workflow-card-chat-toggle' : 'workflow-ai-toggle'}
    aria-label={CHAT_LABEL} aria-expanded={false} aria-controls="workflow-ai-panel"
    title={canvas ? CHAT_LABEL : undefined} onClick={onOpen}>
    {canvas ? <svg aria-hidden="true" width="23" height="23" viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l1.6-4.5a8.5 8.5 0 1 1 15.4-4Z" />
      <path d="M9 12h.1m3.4 0h.1m3.4 0h.1" />
    </svg> : CHAT_LABEL}
  </button>;
}

export function WorkflowEditChat({ scope, file, content, step, disabled, inputRef, closeRef, open, onClose, onRemoveStep, onApply }: {
  scope: WorkflowEditorScope;
  file: string;
  content: string;
  step?: string;
  disabled: boolean;
  inputRef: Ref<HTMLTextAreaElement>;
  closeRef: Ref<HTMLButtonElement>;
  open: boolean;
  onClose: () => void;
  onRemoveStep: () => void;
  onApply: (content: string) => void;
}) {
  const [messages, setMessages] = useState<WorkflowChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [proposal, setProposal] = useState<Proposal>();
  const [error, setError] = useState('');
  const [pending, setPending] = useState<{ message: string; startedAt: number }>();
  const sending = pending !== undefined;
  const speech = useSpeechInput(JSON.stringify([scope, file, step]), open && !disabled && !sending,
    (text) => setInput((current) => {
      const combined = current + text;
      const next = combined.slice(0, 4_000);
      const lastCodeUnit = next.charCodeAt(next.length - 1);
      const nextCodeUnit = combined.charCodeAt(next.length);
      return lastCodeUnit >= 0xD800 && lastCodeUnit <= 0xDBFF && nextCodeUnit >= 0xDC00 && nextCodeUnit <= 0xDFFF
        ? next.slice(0, -1) : next;
    }));
  const request = useRef<AbortController>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function send() {
    const message = input.trim();
    if (message === '' || request.current !== null || disabled) return;
    speech.cancel();
    const controller = new AbortController();
    request.current = controller;
    setPending({ message, startedAt: performance.now() });
    setError('');
    try {
      const reply = await requestWorkflowEdit(scope, file, { content, message, step, history: messages.slice(-12) }, controller.signal);
      if (controller.signal.aborted) return;
      setMessages([...messages, { role: 'user', text: message }, { role: 'assistant', text: reply.message }]);
      setInput('');
      if (reply.content !== null) setProposal({ before: content, after: reply.content });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '編集案を取得できませんでした。');
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setPending(undefined);
      }
    }
  }

  function cancel() {
    request.current?.abort();
    request.current = null;
    setPending(undefined);
  }

  const outdated = proposal !== undefined && proposal.before !== content;
  return <aside id="workflow-ai-panel" className="workflow-edit-chat" aria-labelledby="workflow-ai-heading"
    onKeyDown={(event) => {
      if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      speech.cancel();
      onClose();
    }}>
    <div className="editor-chat-heading">
      <h3 id="workflow-ai-heading">{CHAT_LABEL}</h3>
      <button type="button" ref={closeRef} aria-label="AIと作るを閉じる" onClick={() => { speech.cancel(); onClose(); }}>×</button>
    </div>
    <EditorChatTranscript messages={messages} pending={pending?.message} open={open} />
    {proposal !== undefined && <section className="workflow-edit-proposal" aria-label="Workflow の変更案">
      <h4>変更案</h4>
      <WorkflowDiff proposal={proposal} />
      {outdated && <p role="status">下書きが変わりました。変更案を作り直してください。</p>}
      <div className="scope">
        <button type="button" onClick={() => setProposal(undefined)}>取り消す</button>
        <button type="button" className="primary" disabled={outdated || disabled || sending} onClick={() => {
          onApply(proposal.after);
          setProposal(undefined);
        }}>下書きに反映</button>
      </div>
    </section>}
    {error !== '' && <p role="alert">{error}</p>}
    <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
      {step !== undefined && <ComposerAttachment label={<AttachmentText kind="ステップ" title={step} />} onRemove={onRemoveStep} />}
      <textarea ref={inputRef} aria-label="AI へのメッセージ" placeholder="作りたい手順や質問を入力" value={sending ? '' : input} maxLength={4_000} rows={3}
        disabled={sending || disabled} onChange={(event) => setInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault(); void send();
          }
        }} />
      <div className="editor-chat-actions">
        <SpeechInputButton speech={speech} />
        {pending !== undefined ? <div className="scope"><EditorChatActivity startedAt={pending.startedAt} />
          <button type="button" onClick={cancel}>中断</button></div>
          : <button className="primary" disabled={disabled || input.trim() === ''}>送信</button>}
      </div>
    </form>
  </aside>;
}

function WorkflowDiff({ proposal }: { proposal: Proposal }) {
  const before = proposal.before.split('\n');
  const after = proposal.after.split('\n');
  const shorter = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < shorter && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < shorter - prefix && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  const start = Math.max(0, prefix - 2);
  const unchanged = before.slice(start, prefix);
  const removed = before.slice(prefix, before.length - suffix);
  const added = after.slice(prefix, after.length - suffix);
  return <pre className="workflow-edit-diff" aria-label="YAML の差分" tabIndex={0}>
    <span className="small">{`@@ ${start + 1} @@\n`}</span>
    {unchanged.map((line, index) => <span key={index}>{`  ${line}\n`}</span>)}
    {removed.map((line, index) => <del key={index}>{`- ${line}\n`}</del>)}
    {added.map((line, index) => <ins key={index}>{`+ ${line}\n`}</ins>)}
    {suffix > 0 && <span>{before.slice(before.length - suffix, before.length - suffix + 2).map((line) => `  ${line}\n`).join('')}</span>}
  </pre>;
}
