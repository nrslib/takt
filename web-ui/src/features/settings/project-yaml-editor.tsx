import { useEffect, useReducer, useRef, useState } from 'react';
import { getDashboardProjectYaml, saveDashboardProjectYaml, type ProjectYamlSnapshot } from '../../../public/api.js';

export function ProjectYamlEditor({ project, disabled, onSaved }: { project: string; disabled: boolean; onSaved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [version, reload] = useReducer((current: number) => current + 1, 0);
  const [snapshot, setSnapshot] = useState<ProjectYamlSnapshot>();
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [conflict, setConflict] = useState(false);
  const [saved, setSaved] = useState(false);
  const dirty = snapshot !== undefined && draft !== snapshot.content;

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void getDashboardProjectYaml(project, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      setSnapshot(result);
      setDraft(result.content);
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setError(error instanceof Error ? error.message : 'YAML を開けませんでした。');
    });
    return () => controller.abort();
  }, [open, project, version]);

  function reset() {
    setSnapshot(undefined);
    setDraft('');
    setError(undefined);
    setConflict(false);
    setSaved(false);
  }

  async function save() {
    if (snapshot === undefined || !dirty || saving || conflict) return;
    setSaving(true);
    setError(undefined);
    setSaved(false);
    try {
      const result = await saveDashboardProjectYaml(project, { revision: snapshot.revision, content: draft });
      setSnapshot(result);
      setDraft(result.content);
      setSaved(true);
      onSaved();
    } catch (error) {
      setConflict(error instanceof Error && 'status' in error && error.status === 409);
      setError(error instanceof Error ? error.message : 'YAML を保存できませんでした。');
    } finally { setSaving(false); }
  }

  return <div>
    <button type="button" disabled={disabled} onClick={() => { reset(); setOpen(true); dialog.current?.showModal(); }}>YAML を編集</button>
    <dialog ref={dialog} className="project-yaml-dialog" aria-labelledby="project-yaml-title"
      onClose={() => setOpen(false)} onCancel={(event) => { if (dirty || saving) event.preventDefault(); }}>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <header><h2 id="project-yaml-title">.takt/config.yaml</h2></header>
        {snapshot === undefined && error === undefined && <p role="status">YAML を読み込んでいます…</p>}
        {snapshot !== undefined && <textarea aria-label="設定 YAML" spellCheck={false} value={draft} disabled={saving}
          onChange={(event) => { setDraft(event.target.value); if (!conflict) setError(undefined); setSaved(false); }} />}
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
