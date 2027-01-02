import { t } from '../../../public/i18n.js';
import { isProtectedSettingsDraftError, settingsErrorMessage, useSettingsLocale } from './settings-language.js';
import { useEffect, useEffectEvent, useReducer, useRef, useState } from 'react';
import {
  getDashboardConcurrency, getDashboardSettingsFields, getDashboardSettingsYaml, saveDashboardSettingsYaml,
  type SettingsFieldCatalogEntry, type SettingsProject, type SettingsYamlFile, type SettingsYamlEditorSnapshot,
} from '../../../public/api.js';
import { SideDrawer } from '../../shared/side-drawer.js';
import { SettingsDialog } from './settings-dialog.js';
import { SettingsEditChat, type SettingsChatBase } from './settings-edit-chat.js';
import { YamlFieldEditor } from './yaml-field-editor.js';

const FILES = ['config.yaml', 'runtime.yaml'] as const;
type SettingsChange = { file: SettingsYamlFile; project: SettingsProject | null } | 'reload';
type EmptyRecoveryConfirmation = {
  change: 'replace-empty'; trigger: HTMLElement; snapshot: SettingsYamlEditorSnapshot; draft: string;
};

export function SettingsYamlEditor({ visible, projects, sessionReady, sessionError, disabled, onSaving }: {
  visible: boolean;
  projects: readonly SettingsProject[] | undefined;
  sessionReady: boolean;
  sessionError: boolean;
  disabled: boolean;
  onSaving: (saving: boolean) => void;
}) {
  const locale = useSettingsLocale();
  const [file, setFile] = useState<SettingsYamlFile>('config.yaml');
  const [project, setProject] = useState<SettingsProject | null>(null);
  const [raw, setRaw] = useState(false);
  const [activeId, setActiveId] = useState<string>();
  const [version, reload] = useReducer((current: number) => current + 1, 0);
  const [{ snapshot, draft }, setDocument] = useState<{ snapshot?: SettingsYamlEditorSnapshot; draft: string }>({ draft: '' });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<{ cause: unknown; key: string }>();
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  const [concurrency, setConcurrency] = useState<{ value: number } | { error: unknown }>();
  const [catalog, setCatalog] = useState<{ fields: readonly SettingsFieldCatalogEntry[] } | { error: unknown }>();
  const [confirmation, setConfirmation] = useState<{ change: SettingsChange; trigger: HTMLElement } | EmptyRecoveryConfirmation>();
  const [chatOpen, setChatOpen] = useState(false);
  const chatTrigger = useRef<HTMLButtonElement>(null);
  const readRequest = useRef<AbortController>(null);
  const projectId = project?.id ?? null;
  const projectUnavailable = project !== null && projects !== undefined && !projects.some(({ id }) => id === project.id);
  const dirty = snapshot !== undefined && draft !== snapshot.content;
  const locked = disabled || saving;
  const recovering = snapshot?.recovery === true;
  const canSave = snapshot !== undefined && (dirty || recovering && raw)
    && !locked && !conflict && !projectUnavailable;
  const chatDisabled = locked || conflict || projectUnavailable || !sessionReady || recovering;
  const isClean = useEffectEvent(() => !dirty && !saving);
  const pendingReplacement = confirmation?.change === 'replace-empty' ? confirmation : undefined;
  const pending = confirmation?.change === 'replace-empty' ? undefined : confirmation?.change;
  const pendingUnavailable = pending !== undefined && pending !== 'reload' && pending.project !== null
    && projects?.some(({ id }) => id === pending.project?.id) !== true;

  useEffect(() => {
    if (!visible || !sessionReady || projectUnavailable || !isClean()) return;
    const controller = new AbortController();
    readRequest.current = controller;
    setError(undefined);
    setSaved(false);
    void getDashboardSettingsYaml(file, projectId, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setDocument({ snapshot: result, draft: result.content });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setError({ cause: error, key: 'settings.loadFailed' });
    });
    return () => controller.abort();
  }, [file, projectId, projectUnavailable, sessionReady, version, visible]);

  useEffect(() => {
    if (!visible || !sessionReady || projectUnavailable) return;
    const controller = new AbortController();
    void getDashboardSettingsFields(file, projectId, controller.signal).then((fields) => {
      if (!controller.signal.aborted) setCatalog({ fields });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setCatalog({ error });
    });
    return () => controller.abort();
  }, [file, projectId, projectUnavailable, sessionReady, version, visible]);

  useEffect(() => {
    if (projectId === null || projectUnavailable || file !== 'config.yaml' || snapshot === undefined || snapshot.recovery) return;
    const controller = new AbortController();
    setConcurrency(undefined);
    void getDashboardConcurrency(projectId, controller.signal).then(({ concurrency, inputConcurrency }) => {
      if (!controller.signal.aborted) setConcurrency(concurrency === null ? { value: inputConcurrency } : undefined);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setConcurrency({ error });
    });
    return () => controller.abort();
  }, [file, projectId, projectUnavailable, snapshot]);

  useEffect(() => {
    if (!dirty) return;
    const beforeUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [dirty]);

  useEffect(() => {
    if (!visible || projectUnavailable || !sessionReady) setChatOpen(false);
  }, [visible, projectUnavailable, sessionReady]);

  function reset() {
    readRequest.current?.abort();
    setDocument({ draft: '' });
    setError(undefined);
    setConflict(false);
    setSaved(false);
    setActiveId(undefined);
    setConcurrency(undefined);
    setCatalog(undefined);
    setRaw(false);
    setChatOpen(false);
  }

  function changeTarget(nextFile: SettingsYamlFile, nextProject: SettingsProject | null, trigger: HTMLElement) {
    if (locked || (nextFile === file && nextProject?.id === project?.id)) return;
    requestChange({ file: nextFile, project: nextProject }, trigger);
  }

  function requestChange(change: SettingsChange, trigger: HTMLElement) {
    if (dirty) setConfirmation({ change, trigger });
    else applyChange(change);
  }

  function applyChange(change: SettingsChange) {
    reset();
    setConfirmation(undefined);
    if (change === 'reload') reload();
    else {
      setFile(change.file);
      setProject(change.project);
    }
  }

  async function save(trigger: HTMLElement, approved?: EmptyRecoveryConfirmation) {
    if (confirmation !== approved || snapshot === undefined || !canSave) return;
    if (approved !== undefined) {
      setConfirmation(undefined);
      if (approved.snapshot !== snapshot || approved.draft !== draft) return;
    } else if (snapshot.recovery === true && draft.trim() === '') {
      setConfirmation({ change: 'replace-empty', trigger, snapshot, draft });
      return;
    }
    setSaving(true);
    onSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const result = await saveDashboardSettingsYaml(file, projectId, { revision: snapshot.revision, content: draft });
      setDocument({ snapshot: result, draft: result.content });
      setSaved(true);
    } catch (error) {
      setConflict(error instanceof Error && 'status' in error && error.status === 409 && !isProtectedSettingsDraftError(error));
      setError({ cause: error, key: 'settings.saveFailed' });
    } finally {
      setSaving(false);
      onSaving(false);
    }
  }

  function edit(content: string) {
    readRequest.current?.abort();
    setDocument({ snapshot, draft: content });
    if (!conflict) setError(undefined);
    setSaved(false);
  }

  function applyChatProposal(base: SettingsChatBase, content: string): boolean {
    if (!visible || !chatOpen || chatDisabled || base.snapshot !== snapshot || base.draft !== draft) return false;
    edit(content);
    return true;
  }

  function closeChat() {
    setChatOpen(false);
    chatTrigger.current?.focus();
  }

  const localizedCatalog = catalog !== undefined && 'fields' in catalog
    ? { fields: catalog.fields.map(({ english, ...field }) => locale === 'en' ? { ...field, ...english } : field) }
    : catalog;

  return <div className="settings-yaml-editor">
    <div className="settings-yaml-toolbar">
      <div className="scope settings-yaml-target">
        <label className="sr-only" htmlFor="settings-yaml-target">{t('settings.target')}</label>
        <select id="settings-yaml-target" value={projectId ?? ''} disabled={locked} onChange={(event) => {
          const id = event.target.value;
          event.currentTarget.value = projectId ?? '';
          const target = projects?.find((candidate) => candidate.id === id);
          if (id === '' || target !== undefined) changeTarget(file, target ?? null, event.currentTarget);
        }}>
          <option value="">{t('settings.global')}</option>
          {projectUnavailable && <option value={project.id} disabled>{t('settings.unavailableProjectOption', { name: project.name })}</option>}
          {projects !== undefined && projects.length > 0 && <optgroup label={t('settings.projects')}>
            {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </optgroup>}
        </select>
        <div className="scope settings-yaml-files" role="group" aria-label={t('settings.files')}>
          {FILES.map((candidate) => <button key={candidate} type="button" aria-pressed={candidate === file}
            disabled={locked || projectUnavailable} onClick={(event) => changeTarget(candidate, project, event.currentTarget)}>{candidate}</button>)}
        </div>
      </div>
      <div className="scope settings-yaml-actions">
        <button type="button" ref={chatTrigger} disabled={snapshot === undefined || chatDisabled} aria-expanded={chatOpen}
          aria-controls="settings-ai-panel" onClick={() => { if (chatOpen) closeChat(); else setChatOpen(true); }}>{t('settings.chat')}</button>
        <button type="button" disabled={snapshot === undefined || locked}
          onClick={() => setRaw(!raw)}>{t(raw ? 'settings.fieldMode' : 'settings.yamlMode')}</button>
        <button type="button" className="primary" disabled={!canSave} onClick={(event) => { void save(event.currentTarget); }}>
          {t(saving ? 'settings.saving' : 'settings.save')}
        </button>
      </div>
    </div>
    {snapshot === undefined
      ? <div className="settings-yaml-split">
          <section className="settings-yaml-pane" aria-label={t('settings.fields')}>
            <h2>{t('settings.fields')}</h2>
            {error === undefined && !sessionError && !projectUnavailable && <p className="settings-yaml-loading" role="status">{t('settings.loadingYaml')}</p>}
          </section>
          <section className="settings-yaml-pane" aria-label="YAML"><h2>YAML</h2></section>
        </div>
      : <div className="settings-yaml-layout">
          <div className="settings-yaml-document">
            {recovering && <p className="settings-feedback" role="status">{t('settings.yamlRecovery')}</p>}
            <YamlFieldEditor key={JSON.stringify([file, projectId])} source={draft} original={snapshot.content} activeId={activeId}
              disabled={locked || projectUnavailable || recovering && !raw} raw={raw} catalog={recovering ? undefined : localizedCatalog}
              concurrency={recovering ? undefined : concurrency}
              revision={snapshot.revision} onBeginEdit={() => readRequest.current?.abort()} onSelect={setActiveId} onChange={edit} />
          </div>
          {visible && sessionReady && !projectUnavailable && <SideDrawer className="settings-chat-drawer" open={chatOpen}>
            <SettingsEditChat key={JSON.stringify([file, projectId, version])} file={file} projectId={projectId}
              targetName={project?.name ?? t('settings.global')} base={{ snapshot, draft }} open={chatOpen} disabled={chatDisabled}
              onClose={closeChat} onApply={applyChatProposal} onReload={(trigger) => requestChange('reload', trigger)} />
          </SideDrawer>}
        </div>}
    {projectUnavailable && <p className="settings-feedback" data-error="" role="alert">{t('settings.unavailableProjectSave')}</p>}
    {!projectUnavailable && (error !== undefined || saved) && <div className="scope">
      {error !== undefined && <p className="settings-feedback" data-error="" role="alert">{settingsErrorMessage(error.cause, error.key)}</p>}
      {saved && <p className="settings-feedback" role="status">{t('settings.saved')}</p>}
      {(conflict || isProtectedSettingsDraftError(error?.cause) || snapshot === undefined) && <button type="button" disabled={locked}
        onClick={(event) => requestChange('reload', event.currentTarget)}>{t(dirty ? 'settings.reloadDiscard' : 'settings.reload')}</button>}
    </div>}
    {pendingReplacement !== undefined && <SettingsDialog title={t('settings.confirmEmptyRecovery', { file })}
      restoreFocusTo={pendingReplacement.trigger} onCancel={() => setConfirmation(undefined)}>
      <p>{t('settings.emptyRecoveryNotice')}</p>
      <div className="scope settings-dialog-actions">
        <button type="button" data-initial-focus onClick={() => setConfirmation(undefined)}>{t('settings.cancel')}</button>
        <button type="button" disabled={!canSave} onClick={() => { void save(pendingReplacement.trigger, pendingReplacement); }}>
          {t('settings.replaceEmptyRecovery')}
        </button>
      </div>
    </SettingsDialog>}
    {pending !== undefined && <SettingsDialog title={t('settings.unsavedChanges')} restoreFocusTo={confirmation?.trigger}
      onCancel={() => setConfirmation(undefined)}>
      <p>{pending === 'reload' ? t('settings.confirmReload', { file })
        : t('settings.confirmSwitch', { target: pending.project?.name ?? t('settings.global'), file: pending.file })}</p>
      {pendingUnavailable && <p role="alert">{t('settings.targetUnavailable')}</p>}
      <div className="scope settings-dialog-actions">
        <button type="button" data-initial-focus onClick={() => setConfirmation(undefined)}>{t('settings.cancel')}</button>
        <button type="button" disabled={pendingUnavailable} onClick={() => applyChange(pending)}>
          {t(pending === 'reload' ? 'settings.discardReload' : 'settings.discardSwitch')}
        </button>
      </div>
    </SettingsDialog>}
  </div>;
}
