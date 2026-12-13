import { useEffect, useRef, useState } from 'react';
import { requestWorkflowEdit, type WorkflowChatMessage, type WorkflowEditorScope } from '../../../../public/api.js';
import { MarkdownView } from '../../../shared/markdown-view.js';

interface Proposal { before: string; after: string }

export function WorkflowEditChat({ scope, file, content, step, disabled, onApply }: {
  scope: WorkflowEditorScope;
  file: string;
  content: string;
  step?: string;
  disabled: boolean;
  onApply: (content: string) => void;
}) {
  const [messages, setMessages] = useState<WorkflowChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [proposal, setProposal] = useState<Proposal>();
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const request = useRef<AbortController>(null);
  const transcript = useRef<HTMLDivElement>(null);
  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (transcript.current !== null) transcript.current.scrollTop = transcript.current.scrollHeight;
  }, [messages, sending]);

  async function send() {
    const message = input.trim();
    if (message === '' || request.current !== null || disabled) return;
    const controller = new AbortController();
    request.current = controller;
    setSending(true);
    setError('');
    try {
      const reply = await requestWorkflowEdit(scope, file, { content, message, step, history: messages.slice(-12) }, controller.signal);
      if (controller.signal.aborted) return;
      setMessages([...messages, { role: 'user', text: message }, { role: 'assistant', text: reply.message }]);
      setInput('');
      setProposal(reply.content === null ? undefined : { before: content, after: reply.content });
    } catch (cause) {
      if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '編集案を取得できませんでした。');
    } finally {
      if (request.current === controller) {
        request.current = null;
        if (!controller.signal.aborted) setSending(false);
      }
    }
  }

  function cancel() {
    request.current?.abort();
    request.current = null;
    setSending(false);
  }

  const outdated = proposal !== undefined && proposal.before !== content;
  return <aside className="workflow-edit-chat" aria-label="Workflow 編集チャット">
    <h3>チャットで編集</h3>
    {step !== undefined && <p className="small">対象のステップ <code>{step}</code></p>}
    <div className="workflow-edit-chat-messages" ref={transcript} role="log" tabIndex={0}>
      {messages.map((message, index) => <div key={index} className="workflow-edit-chat-message" data-role={message.role}>
        {message.role === 'assistant' ? <MarkdownView text={message.text} /> : <p>{message.text}</p>}
      </div>)}
    </div>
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
      <textarea aria-label="編集リクエスト" placeholder="変更したい内容を入力" value={input} maxLength={4_000} rows={3}
        disabled={sending || disabled} onChange={(event) => setInput(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault(); void send();
          }
        }} />
      {sending ? <div className="scope"><span role="status">変更案を作成中</span><button type="button" onClick={cancel}>中断</button></div>
        : <button className="primary" disabled={disabled || input.trim() === ''}>送信</button>}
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
