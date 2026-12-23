import { useLayoutEffect, useRef, useState } from 'react';
import type { SettingsChatMessage, SettingsChatProposal, SettingsYamlFile, SettingsYamlSnapshot } from '../../../../src/core/models/settings-yaml.js';
import { requestSettingsChat } from '../../../public/api.js';
import { EditorChatActivity, EditorChatTranscript } from '../../shared/editor-chat.js';
import { useSpeechInput } from '../../shared/use-speech-input.js';
import { SpeechInputButton } from '../../shared/speech-input-button.js';

export interface SettingsChatBase {
  snapshot: SettingsYamlSnapshot;
  draft: string;
}

export function SettingsEditChat({ file, projectId, targetName, base, open, disabled, onClose, onReload, onApply }: {
  file: SettingsYamlFile;
  projectId: string | null;
  targetName: string;
  base: SettingsChatBase;
  open: boolean;
  disabled: boolean;
  onClose: () => void;
  onReload: (trigger: HTMLElement) => void;
  onApply: (base: SettingsChatBase, content: string) => boolean;
}) {
  const [messages, setMessages] = useState<SettingsChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [proposal, setProposal] = useState<{ base: SettingsChatBase; result: SettingsChatProposal }>();
  const [error, setError] = useState<{ message: string; conflict: boolean }>();
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<{ message: string; startedAt: number }>();
  const request = useRef<AbortController>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const sending = pending !== undefined;
  const speech = useSpeechInput(JSON.stringify([projectId, file]), open && !disabled && !sending,
    (text) => setInput((current) => {
      const combined = current + text;
      const next = combined.slice(0, 4_000);
      const lastCodeUnit = next.charCodeAt(next.length - 1);
      const nextCodeUnit = combined.charCodeAt(next.length);
      return lastCodeUnit >= 0xD800 && lastCodeUnit <= 0xDBFF && nextCodeUnit >= 0xDC00 && nextCodeUnit <= 0xDFFF
        ? next.slice(0, -1) : next;
    }));
  const stale = proposal !== undefined && (proposal.base.snapshot !== base.snapshot || proposal.base.draft !== base.draft);

  useLayoutEffect(() => {
    if (!open) return;
    if (composer.current?.disabled === false) composer.current.focus();
    else closeButton.current?.focus();
    return () => request.current?.abort();
  }, [open]);

  async function send() {
    const message = input.trim();
    if (!open || disabled || message === '' || request.current !== null) return;
    speech.cancel();
    const controller = new AbortController();
    request.current = controller;
    setPending({ message, startedAt: performance.now() });
    setError(undefined);
    setNotice('');
    try {
      const reply = await requestSettingsChat(file, projectId, {
        content: base.draft, revision: base.snapshot.revision, message, history: messages.slice(-12),
      }, controller.signal);
      if (controller.signal.aborted) return;
      setMessages((current) => [...current, { role: 'user', text: message }, { role: 'assistant', text: reply.message }]);
      setInput('');
      if (reply.proposal !== null) setProposal({ base, result: reply.proposal });
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError({ message: cause instanceof Error ? cause.message : 'AI の応答を取得できませんでした。',
        conflict: cause instanceof Error && 'status' in cause && cause.status === 409 });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setPending(undefined);
      }
    }
  }

  function cancel() {
    request.current?.abort();
    request.current = null;
    setPending(undefined);
  }

  function close() {
    speech.cancel();
    cancel();
    onClose();
  }

  function applyProposal() {
    if (proposal === undefined || disabled || stale || request.current !== null || error?.conflict) return;
    if (onApply(proposal.base, proposal.result.content)) {
      setProposal(undefined);
      setNotice('下書きに反映しました。「保存」でファイルに書き込みます。');
      composer.current?.focus();
    }
  }

  return <aside id="settings-ai-panel" className="settings-edit-chat" aria-labelledby="settings-ai-heading" onKeyDown={(event) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    <div className="editor-chat-heading">
      <h3 id="settings-ai-heading">AIに相談</h3>
      <button type="button" ref={closeButton} aria-label="AIに相談を閉じる" onClick={close}>×</button>
    </div>
    <p className="small settings-chat-target">{targetName} · <code>{file}</code></p>
    <EditorChatTranscript messages={messages} pending={pending?.message} open={open} />
    {proposal !== undefined && <section className="settings-chat-proposal" aria-label="設定の変更案">
      <h4>変更案</h4>
      <ul>{proposal.result.changes.map(({ key, before, after }) => <li key={key}>
        <code>{key}</code>
        <span><del>{before === null ? '未設定' : JSON.stringify(before)}</del>{' → '}<ins>{JSON.stringify(after)}</ins></span>
      </li>)}</ul>
      {stale && <p role="status">下書きが変わりました。変更案を作り直してください。</p>}
      <div className="scope">
        <button type="button" onClick={() => { setProposal(undefined); composer.current?.focus(); }}>取り消す</button>
        <button type="button" className="primary" disabled={disabled || stale || sending || error?.conflict}
          onClick={applyProposal}>下書きに反映</button>
      </div>
    </section>}
    {error !== undefined && <div className="scope">
      <p className="settings-feedback" data-error="" role="alert">{error.message}</p>
      {error.conflict && <button type="button" disabled={disabled} onClick={(event) => onReload(event.currentTarget)}>読み直す</button>}
    </div>}
    {notice !== '' && <p className="settings-feedback" role="status">{notice}</p>}
    <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <textarea ref={composer} aria-label="AI へのメッセージ" aria-describedby="settings-ai-message-help"
        placeholder="設定の意味や変更したいことを入力" value={sending ? '' : input} maxLength={4_000} rows={3}
        disabled={disabled} readOnly={sending} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <p id="settings-ai-message-help" className="small">メッセージと一部の設定値を AI に送ります。認証情報は入力しないでください。</p>
      <div className="editor-chat-actions">
        <SpeechInputButton speech={speech} />
        {pending !== undefined ? <div className="scope"><EditorChatActivity startedAt={pending.startedAt} />
          <button type="button" onClick={() => { cancel(); setNotice('相談を中断しました。'); composer.current?.focus(); }}>中断</button></div>
          : <button className="primary" disabled={disabled || input.trim() === ''}>送信</button>}
      </div>
    </form>
  </aside>;
}
