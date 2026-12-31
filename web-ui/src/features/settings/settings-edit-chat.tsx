import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { parseDocument } from 'yaml';
import { limitSettingsChatText, listSettingsLocalPaths, MAX_SETTINGS_CHAT_HISTORY, MAX_SETTINGS_CHAT_TEXT } from '../../../../src/core/models/settings-yaml.js';
import { LOCAL_PATH_MASK } from '../../../../src/shared/utils/redaction-markers.js';
import { t } from '../../../public/i18n.js';
import { settingsErrorMessage, useSettingsLocale } from './settings-language.js';
import type { SettingsChatMessage, SettingsChatProposal, SettingsChatReply, SettingsChatRequest, SettingsYamlFile, SettingsYamlSnapshot } from '../../../../src/core/models/settings-yaml.js';
import { getDashboardSettingsYaml, releaseSettingsChat, requestSettingsChat, startSettingsChat } from '../../../public/api.js';
import { EditorChatActivity, EditorChatTranscript } from '../../shared/editor-chat.js';
import { useSpeechInput } from '../../shared/use-speech-input.js';
import { SpeechInputButton } from '../../shared/speech-input-button.js';

type HistoryTurn = SettingsChatMessage & { confirmed: boolean; credentialGuidance?: true };

function settingsChatErrorDetail(cause: unknown): object | undefined {
  return cause instanceof Error && 'detail' in cause && cause.detail !== null && typeof cause.detail === 'object'
    ? cause.detail : undefined;
}

function settingsChatStatus(cause: unknown): number | undefined {
  return cause instanceof Error && 'status' in cause && typeof cause.status === 'number' ? cause.status : undefined;
}

function endSettingsConsultation(conversationId: string): void {
  // A disconnect can prevent delivery. The server also clears its state on shutdown.
  void releaseSettingsChat(conversationId).catch(() => undefined);
}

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
  const [chatHistory, setChatHistory] = useState<HistoryTurn[]>([]);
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
  const conversationId = useRef<string>(undefined);
  const previouslyShared = useRef(new Map<string, Set<string>>());
  const composer = useRef<HTMLTextAreaElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const sending = pending !== undefined;
  const speech = useSpeechInput(JSON.stringify([projectId, file]), open && !disabled && !sending,
    (text) => setInput((current) => limitSettingsChatText(current + text)));
  const stale = proposal !== undefined && (proposal.base.snapshot !== base.snapshot || proposal.base.draft !== base.draft);

  useLayoutEffect(() => {
    if (!open) return;
    if (composer.current?.disabled === false) composer.current.focus();
    else closeButton.current?.focus();
    return () => request.current?.abort();
  }, [open]);

  useLayoutEffect(() => {
    function releaseConversation() {
      request.current?.abort();
      const id = conversationId.current;
      conversationId.current = undefined;
      if (id !== undefined) endSettingsConsultation(id);
    }
    function onPageHide(event: PageTransitionEvent) {
      if (!event.persisted) releaseConversation();
    }
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      releaseConversation();
    };
  }, []);

  async function send() {
    const message = input.trim();
    if (!open || disabled || message === '' || request.current !== null) return;
    speech.cancel();
    const controller = new AbortController();
    request.current = controller;
    setInput('');
    setPending(performance.now());
    setError(undefined);
    setNotice('');
    const existingProposal = proposal;
    setProposal(undefined);
    const currentPaths = paths.filter((path) => sharedPaths.includes(path));
    const privatePaths = [...previouslyShared.current].flatMap(([path, forms]) => currentPaths.includes(path) ? [] : [...forms]);
    privatePaths.sort((left, right) => right.length - left.length);
    setSharedPaths([]);
    let history = chatHistory.map((turn) => ({
      ...turn, confirmed: false,
      text: limitSettingsChatText(privatePaths.reduce((redacted, path) => redacted.replaceAll(path, LOCAL_PATH_MASK), turn.text)),
    }));
    setChatHistory(history);
    const earlierCount = Math.max(0, history.length - MAX_SETTINGS_CHAT_HISTORY);
    const recentHistory = history.slice(earlierCount).map(({ role, text }) => ({ role, text }));
    const body = {
      content: base.draft, revision: base.snapshot.revision, message, locale, sharedPaths: currentPaths,
      existingProposal: existingProposal?.result,
    };
    function rememberSharedPaths(sharedPathAliases: SettingsChatReply['sharedPathAliases']) {
      const aliases = new Map(sharedPathAliases?.map(({ index, text }) => [index, text]));
      currentPaths.forEach((path, index) => {
        const forms = previouslyShared.current.get(path) ?? new Set([path]);
        const alias = aliases.get(index);
        if (alias !== undefined) forms.add(alias);
        previouslyShared.current.set(path, forms);
      });
    }
    function confirmHistoryBatch(offset: number, confirmed: readonly SettingsChatMessage[]) {
      const end = offset + confirmed.length;
      const batch = history.slice(offset, end).map((turn, index) => ({
        ...turn, confirmed: true, text: confirmed[index]!.text,
      }));
      history = [...history.slice(0, offset), ...batch, ...history.slice(end)];
      setChatHistory(history);
    }
    let canRestoreProposal = existingProposal !== undefined;
    async function protectHistory(
      start: number, end: number, payload: SettingsChatRequest,
      onReply?: (reply: SettingsChatReply) => void,
    ): Promise<boolean> {
      let offset = start;
      do {
        const historyToProtect = history.slice(offset, Math.min(end, offset + MAX_SETTINGS_CHAT_HISTORY))
          .map(({ role, text }) => ({ role, text }));
        const reply = await requestSettingsChat(file, projectId, { ...payload, historyToProtect }, controller.signal);
        if (controller.signal.aborted) return false;
        const confirmed = reply.history;
        if (confirmed?.length !== historyToProtect.length || confirmed.some((turn, index) => turn.role !== historyToProtect[index]?.role)) {
          throw new Error('Invalid protected Settings history');
        }
        rememberSharedPaths(reply.sharedPathAliases);
        confirmHistoryBatch(offset, confirmed);
        onReply?.(reply);
        offset += confirmed.length;
      } while (offset < end);
      return true;
    }
    async function refreshHistory(end: number, id: string, readLatest: boolean): Promise<boolean> {
      if (end === 0) return true;
      const { content, revision } = readLatest
        ? await getDashboardSettingsYaml(file, projectId, controller.signal)
        : body;
      if (controller.signal.aborted) return false;
      const payload = { ...body, content, revision, conversationId: id, history: [], existingProposal: undefined };
      return protectHistory(0, end, payload);
    }
    try {
      let id = conversationId.current;
      if (id === undefined) {
        // Read the reference even if the panel closes while it is being issued.
        const started = await startSettingsChat(file, projectId);
        if (typeof started.conversationId !== 'string') throw new Error('Invalid Settings conversation reference');
        if (controller.signal.aborted) {
          endSettingsConsultation(started.conversationId);
          return;
        }
        id = started.conversationId;
        conversationId.current = id;
      }
      const protectionPayload = { ...body, history: recentHistory, conversationId: id };
      let canReedit = true;
      const checkProtection = (protectedBatch: SettingsChatReply) => {
        canReedit &&= protectedBatch.userMessage === message;
        canRestoreProposal &&= protectedBatch.existingProposalSafe === true;
      };
      if (earlierCount > 0 && !await protectHistory(0, earlierCount, protectionPayload, checkProtection)) return;
      if (!await protectHistory(earlierCount, history.length, protectionPayload, checkProtection)) return;
      const recent = history.slice(earlierCount);
      const payload = { ...body, history: recent.map(({ role, text }) => ({ role, text })), conversationId: id };
      // The model can identify a secret before the browser receives its response.
      history = history.map((turn) => ({ ...turn, confirmed: false }));
      setChatHistory(history);
      const reply = await requestSettingsChat(file, projectId, payload, controller.signal).catch(async (cause: unknown) => {
        if (controller.signal.aborted) throw cause;
        const detail = settingsChatErrorDetail(cause);
        const status = settingsChatStatus(cause);
        const conflict = status === 409;
        if (detail !== undefined && 'reprotectHistory' in detail && detail.reprotectHistory === true) {
          if (conflict) setError({ cause, conflict });
          try {
            await refreshHistory(history.length, id, true);
          } catch {
            // Keep the original error and only the history confirmed by the completed batches.
          }
        } else if (detail !== undefined) {
          setChatHistory(history.map((turn) => ({ ...turn, confirmed: true })));
          if (status === 502 && canReedit) setInput(message);
          if (status === 502 && canRestoreProposal) setProposal(existingProposal);
        }
        throw cause;
      });
      if (controller.signal.aborted) return;
      rememberSharedPaths(reply.sharedPathAliases);
      confirmHistoryBatch(earlierCount, recent.map((turn, index) => reply.history?.[index] ?? turn));
      if (reply.reprotectHistory && !await refreshHistory(earlierCount, id, false)) return;
      if (controller.signal.aborted) return;
      setChatHistory([
        ...history.map((turn) => ({ ...turn, confirmed: true })),
        ...(reply.userMessage === undefined ? [] : [{ role: 'user' as const, text: reply.userMessage, confirmed: true }]),
        { role: 'assistant', text: reply.message, confirmed: true, credentialGuidance: reply.credentialGuidance },
      ]);
      if (!reply.credentialGuidance) {
        if (reply.proposal !== null) setProposal({ base, result: reply.proposal });
        else if (canRestoreProposal && reply.existingProposalSafe === true) setProposal(existingProposal);
      }
    } catch (cause) {
      if (controller.signal.aborted) return;
      setError({ cause, conflict: settingsChatStatus(cause) === 409 });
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
    <EditorChatTranscript messages={chatHistory.filter((turn) => turn.confirmed).map(({ role, text, credentialGuidance }) => ({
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
        placeholder={t('settings.messagePlaceholder')} value={input} maxLength={MAX_SETTINGS_CHAT_TEXT} rows={3}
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
