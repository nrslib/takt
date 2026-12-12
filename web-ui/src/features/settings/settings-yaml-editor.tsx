import { useEffect, useId, useReducer, useRef, useState } from 'react';
import { getDashboardSettingsYaml, saveDashboardSettingsYaml, type SettingsYamlFile, type SettingsYamlSnapshot } from '../../../public/api.js';
import { YamlFieldEditor } from './yaml-field-editor.js';

export function SettingsYamlEditor({ file, project, scopeLabel, disabled, onSaved }: {
  file: SettingsYamlFile;
  project: string | null;
  scopeLabel: string;
  disabled: boolean;
  onSaved?: () => void;
}) {
  const titleId = useId();
  const [raw, setRaw] = useState(false);
  const [activeId, setActiveId] = useState<string>();
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [version, reload] = useReducer((current: number) => current + 1, 0);
  const [snapshot, setSnapshot] = useState<SettingsYamlSnapshot>();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = snapshot !== undefined && draft !== snapshot.content;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void getDashboardSettingsYaml(file, project, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setSnapshot(result);
      setDraft(result.content);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'YAML を開けませんでした。');
    });
    return () => controller.abort();
  }, [open, file, project, version]);

  function reset() {
    setSnapshot(undefined);
    setDraft('');
    setError(undefined);
    setConflict(false);
    setSaved(false);
    setActiveId(undefined);
  }

  async function save() {
    if (snapshot === undefined || !dirty || saving || conflict) return;
    setSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const result = await saveDashboardSettingsYaml(file, project, { revision: snapshot.revision, content: draft });
      setSnapshot(result);
      setDraft(result.content);
      setSaved(true);
      onSaved?.();
    } catch (error) {
      setConflict(error instanceof Error && 'status' in error && error.status === 409);
      setError(error instanceof Error ? error.message : 'YAML を保存できませんでした。');
    } finally { setSaving(false); }
  }

  function edit(content: string) {
    setDraft(content);
    if (!conflict) setError(undefined);
    setSaved(false);
  }

  return <div>
    <button type="button" disabled={disabled} onClick={() => {
      reset();
      setRaw(false);
      setOpen(true);
      dialog.current?.showModal();
    }}>{file} を編集</button>
    <dialog ref={dialog} className="settings-yaml-dialog" aria-labelledby={titleId}
      onClose={() => { setOpen(false); reset(); }} onCancel={(event) => { if (dirty || saving) event.preventDefault(); }}>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <header className="settings-yaml-header">
          <h2 id={titleId}>{scopeLabel} / {file}</h2>
          {snapshot !== undefined && <button type="button" disabled={saving} onClick={() => setRaw(!raw)}>
            {raw ? '項目で編集' : 'YAML を直接編集'}
          </button>}
        </header>
        {snapshot === undefined && error === undefined && <p role="status">YAML を読み込んでいます…</p>}
        {snapshot !== undefined && (raw
          ? <textarea className="settings-yaml-raw" aria-label="設定 YAML" spellCheck={false} value={draft} disabled={saving}
            onChange={(event) => edit(event.target.value)} />
          : <YamlFieldEditor source={draft} original={snapshot.content} activeId={activeId} disabled={saving}
            onSelect={setActiveId} onChange={edit} onEditRaw={() => setRaw(true)} />)}
        {error !== undefined && <p className="settings-feedback" data-error="" role="alert">{error}</p>}
        {saved && <p className="settings-feedback" role="status">保存しました。</p>}
        <footer className="scope">
          {(conflict || (snapshot === undefined && error !== undefined)) && <button type="button"
            onClick={() => { reset(); reload(); }}>{dirty ? '変更を破棄して読み直す' : '読み直す'}</button>}
          <button type="button" disabled={saving} onClick={() => dialog.current?.close()}>{dirty ? '変更を破棄して閉じる' : '閉じる'}</button>
          <button type="submit" className="primary" disabled={!dirty || saving || conflict}>{saving ? '保存中…' : '保存'}</button>
        </footer>
      </form>
    </dialog>
  </div>;
}
