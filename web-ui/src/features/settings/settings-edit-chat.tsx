import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseDocument } from 'yaml';
import { listSettingsLocalPaths } from '../../../../src/core/models/settings-yaml.js';
import { t } from '../../../public/i18n.js';
import { settingsErrorMessage, useSettingsLocale } from './settings-language.js';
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
  const locale = useSettingsLocale();
  const [messages, setMessages] = useState<(SettingsChatMessage & { credentialGuidance?: true })[]>([]);
  const [input, setInput] = useState('');
  const [proposal, setProposal] = useState<{ base: SettingsChatBase; result: SettingsChatProposal }>();
  const [error, setError] = useState<{ cause: unknown; conflict: boolean }>();
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<number>();
  const [sharedPaths, setSharedPaths] = useState<readonly string[]>([]);
  const paths = useMemo(() => {
    if (!open) return [];
    try {
      const document = parseDocument(base.draft);
      return document.errors.length === 0 ? listSettingsLocalPaths(document.toJS(), file) : [];
    } catch { return []; }
  }, [base.draft, file, open]);
  const request = useRef<AbortController>(null);
  const previouslyShared = useRef(new Set<string>());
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
    setPending(performance.now());
    setError(undefined);
    setNotice('');
    const currentPaths = paths.filter((path) => sharedPaths.includes(path));
    const privatePaths = [...previouslyShared.current].filter((path) => !currentPaths.includes(path));
    for (const path of currentPaths) previouslyShared.current.add(path);
    setSharedPaths([]);
    try {
      const reply = await requestSettingsChat(file, projectId, {
        content: base.draft, revision: base.snapshot.revision, message, locale,
        history: messages.slice(-12).map(({ role, text }) => ({
          role, text: privatePaths.reduce((redacted, path) => redacted.replaceAll(path, '[LOCAL PATH]'), text),
        })),
        sharedPaths: currentPaths,
      }, controller.signal);
      if (controller.signal.aborted) return;
      setInput('');
      setMessages((current) => [
        ...current,
        ...(reply.userMessage === undefined ? [] : [{ role: 'user' as const, text: reply.userMessage }]),
        { role: 'assistant', text: reply.message, credentialGuidance: reply.credentialGuidance },
      ]);
      if (reply.credentialGuidance) setProposal(undefined);
      else if (reply.proposal !== null) setProposal({ base, result: reply.proposal });
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError({ cause,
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
    setSharedPaths([]);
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
      setNotice('settings.applied');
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
      <h3 id="settings-ai-heading">{t('settings.chat')}</h3>
      <button type="button" ref={closeButton} aria-label={t('settings.closeChat')} onClick={close}>×</button>
    </div>
    <p className="small settings-chat-target">{targetName} · <code>{file}</code></p>
    <EditorChatTranscript messages={messages.map(({ role, text, credentialGuidance }) => ({
      role, text: credentialGuidance ? t('settings.credentialGuidance') : text,
    }))} open={open} />
    {proposal !== undefined && <section className="settings-chat-proposal" aria-label={t('settings.proposal')}>
      <h4>{t('settings.proposalTitle')}</h4>
      <ul>{proposal.result.changes.map((change) => <li key={JSON.stringify(change.path)}>
        <code>{change.path.map((part) => typeof part === 'string' && part.includes('.') ? `[${JSON.stringify(part)}]` : part).join('.')}</code>
        <span><del>{change.op === 'add' ? t('settings.unset') : JSON.stringify(change.before)}</del>{' → '}
          <ins>{change.op === 'remove' ? t('settings.removed') : JSON.stringify(change.after)}</ins></span>
      </li>)}</ul>
      {stale && <p role="status">{t('settings.stale')}</p>}
      <div className="scope">
        <button type="button" onClick={() => { setProposal(undefined); composer.current?.focus(); }}>{t('settings.discard')}</button>
        <button type="button" className="primary" disabled={disabled || stale || sending || error?.conflict}
          onClick={applyProposal}>{t('settings.apply')}</button>
      </div>
    </section>}
    {error !== undefined && <div className="scope">
      <p className="settings-feedback" data-error="" role="alert">{settingsErrorMessage(error.cause, 'settings.chatFailed')}</p>
      {error.conflict && <button type="button" disabled={disabled} onClick={(event) => onReload(event.currentTarget)}>{t('settings.reload')}</button>}
    </div>}
    {notice !== '' && <p className="settings-feedback" role="status">{t(notice)}</p>}
    <form onSubmit={(event) => { event.preventDefault(); void send(); }}>
      <textarea ref={composer} aria-label={t('settings.message')} aria-describedby="settings-ai-message-help"
        placeholder={t('settings.messagePlaceholder')} value={sending ? '' : input} maxLength={4_000} rows={3}
        disabled={disabled} readOnly={sending} onChange={(event) => setInput(event.target.value)} onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <p id="settings-ai-message-help" className="small">{t('settings.help')}</p>
      {paths.length > 0 && <details>
        <summary>{t('settings.sharePaths')}</summary>
        {paths.map((path) => <div key={path}><label>
          <input type="checkbox" checked={sharedPaths.includes(path)} disabled={disabled || sending}
            onChange={(event) => setSharedPaths((selected) => event.target.checked
              ? [...selected, path] : selected.filter((entry) => entry !== path))} /> <code>{path}</code>
        </label></div>)}
      </details>}
      <div className="editor-chat-actions">
        <SpeechInputButton speech={speech} />
        {pending !== undefined ? <div className="scope"><EditorChatActivity startedAt={pending} labels={{ waiting: t('settings.waiting'), elapsed: (seconds) => t('settings.elapsed', { seconds }) }} />
          <button type="button" onClick={() => { cancel(); setNotice('settings.cancelled'); composer.current?.focus(); }}>{t('settings.cancelChat')}</button></div>
          : <button className="primary" disabled={disabled || input.trim() === ''}>{t('settings.send')}</button>}
      </div>
    </form>
  </aside>;
}
